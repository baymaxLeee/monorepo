package task

import (
	"context"
	"errors"

	"time"

	domain "github.com/example/monorepo/canvas/internal/domain/task"
)

const (
	localAsyncClaimLease        = 2 * time.Minute
	localAsyncExecutionTimeout  = 45 * time.Minute
	localAsyncHeartbeatInterval = 2 * time.Minute
)

// LocalAsyncExecutor keeps a Canvas-owned durable task inside the Canvas
// boundary. Implementations must be idempotent because an expired execution
// lease can be reclaimed after a worker process exits.
type LocalAsyncExecutor interface {
	RunType() domain.RunType
	Execute(context.Context, Attempt) error
	CommitFailure(context.Context, Attempt) error
}

type LocalAsyncStore interface {
	ClaimDueAsyncDispatches(context.Context, time.Time, time.Time, int) ([]domain.AsyncDispatch, error)
}

type LocalAsyncCoordinator interface {
	WriteExecution(context.Context, domain.AsyncDispatch, bool, func(context.Context) error) error
	Claim(context.Context, string, domain.RunType) (domain.AsyncDispatch, bool, error)
	Heartbeat(context.Context, domain.AsyncDispatch) (domain.AsyncDispatch, bool, error)
	Release(context.Context, domain.AsyncDispatch) (bool, error)
}

type LocalAsyncWorker struct {
	store       LocalAsyncStore
	coordinator LocalAsyncCoordinator
	executors   map[domain.RunType]LocalAsyncExecutor
	clock       Clock
}

func NewLocalAsyncWorker(
	store LocalAsyncStore,
	coordinator LocalAsyncCoordinator,
	executors []LocalAsyncExecutor,
	clock Clock,
) *LocalAsyncWorker {
	byRunType := make(map[domain.RunType]LocalAsyncExecutor, len(executors))
	for _, executor := range executors {
		if executor != nil {
			byRunType[executor.RunType()] = executor
		}
	}
	return &LocalAsyncWorker{store: store, coordinator: coordinator, executors: byRunType, clock: clock}
}

func (worker *LocalAsyncWorker) Claim(ctx context.Context, limit int) ([]domain.AsyncDispatch, error) {
	if worker == nil || worker.store == nil || worker.coordinator == nil || worker.clock == nil {
		return nil, errors.New("local async worker is not configured")
	}
	if limit <= 0 {
		return nil, nil
	}
	now := worker.clock.Now()
	return worker.store.ClaimDueAsyncDispatches(ctx, now, now.Add(localAsyncClaimLease), limit)
}

func (worker *LocalAsyncWorker) ProcessClaim(ctx context.Context, claim domain.AsyncDispatch) error {
	executor := worker.executors[claim.RunType]
	if executor == nil {
		return errors.New("local async executor is not configured")
	}
	if claim.ExecutionState == domain.AsyncExecutionFailurePending {
		return executor.CommitFailure(ctx, Attempt{claim, worker.coordinator})
	}

	dispatch, claimed, err := worker.coordinator.Claim(ctx, claim.TaskRunID, claim.RunType)
	if err != nil || !claimed {
		return err
	}
	if dispatch.RecoveryExpired(worker.clock.Now()) {
		return executor.CommitFailure(ctx, Attempt{dispatch, worker.coordinator})
	}

	workCtx, cancel := context.WithTimeout(ctx, localAsyncExecutionTimeout)
	defer cancel()
	done := make(chan error, 1)
	attempt := Attempt{dispatch, worker.coordinator}
	go func() { done <- executor.Execute(workCtx, attempt) }()

	ticker := time.NewTicker(localAsyncHeartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			if err == nil || errors.Is(err, ErrExecutionLeaseLost) {
				return err
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if dispatch.RecoveryExpired(worker.clock.Now()) {
				return executor.CommitFailure(ctx, attempt)
			}
			_, releaseErr := worker.coordinator.Release(ctx, dispatch)
			return errors.Join(err, releaseErr)
		case <-ticker.C:
			updated, ok, err := worker.coordinator.Heartbeat(workCtx, dispatch)
			if err != nil || !ok {
				cancel()
				// A concurrent successful finish removes the row before renewal.
				if executionErr := <-done; executionErr != nil {
					return errors.Join(err, executionErr, ErrExecutionLeaseLost)
				}
				return nil
			}
			dispatch = updated
		case <-workCtx.Done():
			cancel()
			if err := <-done; err == nil {
				return nil
			}
			return workCtx.Err()
		}
	}
}
