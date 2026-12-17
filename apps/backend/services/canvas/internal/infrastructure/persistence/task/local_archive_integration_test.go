//go:build integration

package task

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	archive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	app "github.com/example/monorepo/canvas/internal/application/task"
	d "github.com/example/monorepo/canvas/internal/domain/task"
	dbclaim "github.com/example/monorepo/canvas/internal/infrastructure/persistence/assetclaim"
	dbarchive "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvasarchive"
	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type executionClock struct{ now time.Time }

func (c *executionClock) Now() time.Time         { return c.now }
func (c *executionClock) NewID() (string, error) { return uuid.NewString(), nil }

type archiveBuilder func(context.Context, archive.Execution) (archive.SuccessResult, error)

func (b archiveBuilder) Build(ctx context.Context, input archive.Execution) (archive.SuccessResult, error) {
	return b(ctx, input)
}

type rejectCompletion struct{ *Repository }

func (r rejectCompletion) CompleteAsyncExecution(context.Context, d.AsyncDispatch) (bool, error) {
	return false, nil
}

func TestLocalArchivePublication(t *testing.T) {

	ctx := context.Background()
	pool, e := pgxpool.New(ctx, os.Getenv("CANVAS_STREAM_TEST_DSN"))
	if e != nil {
		t.Fatal(e)
	}
	defer pool.Close()
	store := transaction.New(pool)
	r := NewRepository(store)
	a := dbarchive.NewRepository(store)
	for _, scenario := range []string{"takeover", "rollback", "heartbeat"} {
		t.Run(scenario, func(t *testing.T) {
			rollback := errors.New("rollback fixture")
			err := store.WithinTransaction(ctx, func(ctx context.Context) error {
				now := time.Now().UTC().Truncate(time.Millisecond)
				c := &executionClock{now}
				svc := archive.NewService(a, a, r, r, store, c, c, archive.WithClaimIntents(dbclaim.NewRepository(store)))
				run := seedArchive(t, ctx, store, r, a, now)
				id := run.ID
				check := func(err error) {
					t.Helper()
					if err != nil {
						t.Fatal(err)
					}
				}
				coord := app.NewAsyncExecutionCoordinator(r, r, store, nil, c, c)
				if scenario == "rollback" {
					coord = app.NewAsyncExecutionCoordinator(rejectCompletion{r}, r, store, nil, c, c)
				}
				var builds int
				media := archiveBuilder(func(ctx context.Context, _ archive.Execution) (archive.SuccessResult, error) {
					builds++
					if scenario == "takeover" {
						c.now = now.Add(7 * time.Minute)
						rows, err := r.ClaimDueAsyncDispatches(ctx, c.now, c.now.Add(time.Minute), 1)
						if err != nil || len(rows) != 1 {
							return archive.SuccessResult{}, errors.New("expired task not recovered")
						}
						if _, ok, err := coord.Claim(ctx, id, run.RunType); err != nil || !ok {
							return archive.SuccessResult{}, errors.New("other worker could not take over")
						}
					}
					if scenario == "heartbeat" {
						owned, err := r.GetAsyncDispatch(ctx, id)
						if err != nil {
							return archive.SuccessResult{}, err
						}
						if _, ok, err := coord.Heartbeat(ctx, owned); err != nil || !ok {
							return archive.SuccessResult{}, errors.New("heartbeat failed")
						}
					}
					return archive.SuccessResult{AssetID: "asset", RevisionID: "revision", SHA256: "checksum", Size: 128, RetentionStartedAt: now}, nil
				})
				worker := app.NewLocalAsyncWorker(r, coord, []app.LocalAsyncExecutor{archive.NewExecutor(svc, media)}, c)
				due, err := worker.Claim(ctx, 1)
				check(err)
				if len(due) != 1 || due[0].TaskRunID != id {
					t.Fatalf("due = %v", due)
				}
				processErr := worker.ProcessClaim(ctx, due[0])
				saved, err := r.GetTaskRun(ctx, id)
				check(err)
				item, err := a.GetByTaskRunID(ctx, id)
				check(err)
				_, dispatchErr := r.GetAsyncDispatch(ctx, id)
				switch scenario {
				case "heartbeat":
					check(processErr)
					if saved.Status != d.StatusSucceeded || item.OutputAssetID != "asset" || !errors.Is(dispatchErr, app.ErrNotFound) {
						t.Fatalf("terminal write not atomic: %s / %s / %v", saved.Status, item.OutputAssetID, dispatchErr)
					}
					// Recovery of an already terminal task must consume its orphan row.
					check(r.CreateAsyncDispatch(ctx, d.AsyncDispatch{TaskRunID: id, RunType: run.RunType, DeliveryState: d.AsyncDeliveryPending, ExecutionState: d.AsyncExecutionWaiting, NextDispatchAt: now, DeliveryVersion: 1, ExecutionVersion: 1, CreatedAt: now, UpdatedAt: now}))
					due, err = worker.Claim(ctx, 1)
					check(err)
					if _, err = r.GetAsyncDispatch(ctx, id); len(due) != 0 || !errors.Is(err, app.ErrNotFound) {
						t.Fatalf("terminal task still dispatched: %v %v", due, err)
					}
				default:
					check(dispatchErr)
					if !errors.Is(processErr, app.ErrExecutionLeaseLost) || saved.Terminal() || item.Status != d.StatusRunning {
						t.Fatalf("lost lease published: %s, %s, %v", saved.Status, item.Status, processErr)
					}
					if (scenario == "takeover") != (item.OutputAssetID == "") {
						t.Fatalf("checkpoint %q", item.OutputAssetID)
					}
				}
				if builds != 1 {
					t.Fatalf("build count %d", builds)
				}
				return rollback
			})
			if !errors.Is(err, rollback) {
				t.Fatal(err)
			}
		})
	}
}

func seedArchive(t *testing.T, ctx context.Context, store *transaction.Store, r *Repository, a *dbarchive.Repository, now time.Time) d.TaskRun {
	t.Helper()
	id := uuid.Must(uuid.NewV7()).String()
	run := d.TaskRun{ID: id, TenantID: id, WorkspaceID: &id, CreatedBy: "creator", RunType: d.RunTypeCanvasVideoArchiveExport, SubjectType: d.SubjectTypeCanvas, SubjectID: id, Status: d.StatusRunning, StateVersion: 2, StartedAt: &now, CreatedAt: now, UpdatedAt: now}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := store.DB(ctx).Exec(ctx, "INSERT INTO projects(id,tenant_id,workspace_id,name,created_by,created_at,updated_at,deleted_at) VALUES($1,$2,$3,'test','creator',now(),now(),0)", id, id, id)
	check(err)
	_, err = store.DB(ctx).Exec(ctx, "INSERT INTO canvases(id,project_id,tenant_id,workspace_id,name,created_by,created_at,updated_at,deleted_at) VALUES($1,$2,$3,$4,'test','creator',now(),now(),0)", id, id, id, id)
	check(err)
	check(r.Create(ctx, run))
	check(a.Create(ctx, archive.Export{TaskRunID: id, TenantID: id, WorkspaceID: &id, ProjectID: id, CanvasID: id, CreatedBy: "creator", Status: d.StatusRunning, CleanupStatus: archive.CleanupStatusWaiting, StartedAt: &now, CreatedAt: now, UpdatedAt: now}, nil))
	check(r.CreateAsyncDispatch(ctx, d.AsyncDispatch{TaskRunID: id, RunType: run.RunType, DeliveryState: d.AsyncDeliveryPending, ExecutionState: d.AsyncExecutionWaiting, NextDispatchAt: now, DeliveryVersion: 1, ExecutionVersion: 1, CreatedAt: now, UpdatedAt: now}))

	return run
}

type archiveRaceStore struct {
	*Repository
	afterLock func(context.Context) error
}

func (s archiveRaceStore) LockAsyncDispatch(ctx context.Context, id string) (d.AsyncDispatch, error) {
	row, err := s.Repository.LockAsyncDispatch(ctx, id)
	if err != nil {
		return row, err
	}
	return row, s.afterLock(ctx)
}

// The worker already owns the dispatch when the cancellation arrives. Wait for
// PostgreSQL to confirm the dependency before letting it write the archive.
func TestArchiveCancellationDuringWorkerWrite(t *testing.T) {
	for _, stage := range []string{"checkpoint", "finish"} {
		t.Run(stage, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			pool, err := pgxpool.New(ctx, os.Getenv("CANVAS_STREAM_TEST_DSN"))
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			store := transaction.New(pool)
			r := NewRepository(store)
			a := dbarchive.NewRepository(store)
			now := time.Now().UTC().Truncate(time.Millisecond)
			c := &executionClock{now}
			svc := archive.NewService(a, a, r, r, store, c, c, archive.WithClaimIntents(dbclaim.NewRepository(store)))
			run := seedArchive(t, ctx, store, r, a, now)
			id := run.ID
			defer func() {
				for _, statement := range []string{
					"DELETE FROM asset_claim_intents WHERE owner_id=$1 AND owner_type='canvas_archive'",
					"DELETE FROM async_dispatches WHERE task_run_id=$1",
					"DELETE FROM canvas_video_archive_export_inputs WHERE task_run_id=$1",
					"DELETE FROM canvas_video_archive_exports WHERE task_run_id=$1",
					"DELETE FROM task_runs WHERE id=$1",
					"DELETE FROM canvases WHERE id=$1",
					"DELETE FROM projects WHERE id=$1",
				} {
					if _, err := pool.Exec(context.Background(), statement, id); err != nil {
						t.Error(err)
					}
				}
			}()
			input := archive.GetInput{Scope: archive.Scope{TenantID: id, WorkspaceID: &id, CallerID: "creator"}, ProjectID: id, CanvasID: id, TaskRunID: id}
			cancelled := make(chan error, 1)
			afterLock := func(tx context.Context) error {
				go func() { cancelled <- svc.Cancel(ctx, input) }()
				for {
					var blocked bool
					if err := store.DB(tx).QueryRow(tx, "SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))").Scan(&blocked); err != nil {
						return err
					}
					if blocked {
						break
					}
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(5 * time.Millisecond):
					}
				}
				return nil
			}
			coord := app.NewAsyncExecutionCoordinator(archiveRaceStore{r, afterLock}, r, store, nil, c, c)
			output := archive.SuccessResult{AssetID: "asset", RevisionID: "revision", Size: 128, SHA256: "checksum", RetentionStartedAt: now}
			media := archiveBuilder(func(context.Context, archive.Execution) (archive.SuccessResult, error) {
				return archive.SuccessResult{}, errors.New("unexpected rebuild")
			})
			worker := app.NewLocalAsyncWorker(r, coord, []app.LocalAsyncExecutor{archive.NewExecutor(svc, media)}, c)
			due, err := worker.Claim(ctx, 1)
			if err != nil || len(due) != 1 || due[0].TaskRunID != id {
				t.Fatalf("dispatch: %v %v", due, err)
			}
			var workerErr error
			var expected d.Status = d.StatusCancelled
			if stage == "finish" {
				expected = d.StatusSucceeded
				if ok, err := a.RecordOutput(ctx, id, run.Status, output, now); err != nil || !ok {
					t.Fatalf("seed output: %t %v", ok, err)
				}
				workerErr = worker.ProcessClaim(ctx, due[0])
			} else {
				claim, ok, err := coord.Claim(ctx, id, run.RunType)
				if err != nil || !ok {
					t.Fatalf("claim: %t %v", ok, err)
				}
				workerErr = coord.WriteExecution(ctx, claim, false, func(tx context.Context) error {
					updated, err := a.RecordOutput(tx, id, run.Status, output, now)
					if err == nil && !updated {
						return errors.New("worker lost archive while holding dispatch")
					}
					return err
				})
			}
			if workerErr != nil {
				t.Fatal(workerErr)
			}

			select {
			case err := <-cancelled:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			saved, err := r.GetTaskRun(ctx, id)
			if err != nil || saved.Status != expected {
				t.Fatalf("task status %s: %v", saved.Status, err)
			}
			item, err := a.GetByTaskRunID(ctx, id)
			if err != nil || item.Status != expected || item.OutputAssetID != "asset" {
				t.Fatalf("archive %s / %q: %v", item.Status, item.OutputAssetID, err)
			}
			if _, err := r.GetAsyncDispatch(ctx, id); !errors.Is(err, app.ErrNotFound) {
				t.Fatalf("terminal dispatch: %v", err)
			}
			if err := svc.Cancel(ctx, input); err != nil {
				t.Fatalf("repeat cancellation: %v", err)
			}
		})
	}
}
