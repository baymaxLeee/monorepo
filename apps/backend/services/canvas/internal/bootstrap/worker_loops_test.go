package bootstrap

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	app "github.com/example/monorepo/canvas/internal/application/task"
	task "github.com/example/monorepo/canvas/internal/domain/task"
	"github.com/example/monorepo/httpserver-go/lifecycle"
)

type stalledClaim struct {
	app.LocalAsyncCoordinator
	app.LocalAsyncStore
	entered chan struct{}
	release chan struct{}
}

func (s *stalledClaim) ClaimDueAsyncDispatches(context.Context, time.Time, time.Time, int) ([]task.AsyncDispatch, error) {
	return []task.AsyncDispatch{{RunType: "fixture", TaskRunID: "one"}}, nil
}
func (s *stalledClaim) Claim(context.Context, string, task.RunType) (task.AsyncDispatch, bool, error) {
	close(s.entered)
	<-s.release
	return task.AsyncDispatch{}, false, nil
}

type executor struct{ app.LocalAsyncExecutor }

func (executor) RunType() task.RunType { return "fixture" }

func TestWorkerJoinsClaimBeforeReturning(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	s := &stalledClaim{entered: make(chan struct{}), release: make(chan struct{})}
	worker := app.NewLocalAsyncWorker(s, s, []app.LocalAsyncExecutor{executor{}}, utcClock{})
	done := make(chan struct{})
	go func() { runLocalAsyncWorker(ctx, context.Background(), worker); close(done) }()
	select {
	case <-s.entered:
	case <-time.After(time.Second):
		t.Fatal("no claim")
	}
	stop()
	select {
	case <-done:
		t.Error("worker returned with a live claim")
	case <-time.After(30 * time.Millisecond):
	}
	close(s.release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker did not finish")
	}
}

func TestDrainStopsAdmissionBeforeCancellingActiveWork(t *testing.T) {
	for _, stalled := range []bool{false, true} {
		ctx, stop := context.WithCancel(context.Background())
		entered := make(chan struct{})
		exited := make(chan struct{})
		release := make(chan struct{})
		worker := func(admission, work context.Context) {
			close(entered)
			<-admission.Done()
			if work.Err() != nil {
				t.Error("work cancelled before grace period")
			}
			if stalled {
				<-release
			} else {
				<-work.Done()
			}
			close(exited)
		}
		go func() { <-entered; stop() }()
		err := (lifecycle.Host{HTTP: &http.Server{Addr: "127.0.0.1:0", Handler: http.NotFoundHandler()}, ShutdownTimeout: 150 * time.Millisecond, WorkGrace: 50 * time.Millisecond, ClaimWorkers: []lifecycle.ClaimWorker{worker}}).Run(ctx)
		if stalled {
			close(release)
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("missing shutdown timeout: %v", err)
			}
		} else if err != nil {
			t.Fatal(err)
		} else {
			select {
			case <-exited:
			default:
				t.Fatal("returned before work exited")
			}
		}
		<-exited
	}
}
