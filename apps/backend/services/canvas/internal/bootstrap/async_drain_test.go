package bootstrap

import (
	"context"
	"testing"
	"time"

	task "github.com/example/monorepo/canvas/internal/application/task"
	d "github.com/example/monorepo/canvas/internal/domain/task"
)

type drainProbe struct {
	started, release, finished chan struct{}
	issued                     bool
}

func (p *drainProbe) Now() time.Time     { return time.Now() }
func (p *drainProbe) RunType() d.RunType { return d.RunTypeCanvasVideoArchiveExport }
func (p *drainProbe) Execute(ctx context.Context, _ task.Attempt) error {
	close(p.started)
	<-ctx.Done()
	<-p.release
	close(p.finished)
	return ctx.Err()
}

func (p *drainProbe) CommitFailure(context.Context, task.Attempt) error { return nil }
func (p *drainProbe) ClaimDueAsyncDispatches(context.Context, time.Time, time.Time, int) ([]d.AsyncDispatch, error) {
	if p.issued {
		return nil, nil
	}
	p.issued = true
	return []d.AsyncDispatch{{TaskRunID: "job", RunType: p.RunType(), CreatedAt: p.Now()}}, nil
}

func (p *drainProbe) WriteExecution(context.Context, d.AsyncDispatch, bool, func(context.Context) error) error {
	panic("unexpected publication")
}

func (p *drainProbe) Claim(context.Context, string, d.RunType) (d.AsyncDispatch, bool, error) {
	return d.AsyncDispatch{TaskRunID: "job", RunType: p.RunType(), CreatedAt: p.Now()}, true, nil
}

func (p *drainProbe) Heartbeat(context.Context, d.AsyncDispatch) (d.AsyncDispatch, bool, error) {
	panic("unexpected heartbeat")
}

func (p *drainProbe) Release(context.Context, d.AsyncDispatch) (bool, error) {
	panic("unexpected release")
}

func TestAsyncWorkerWaitsForInflightCleanup(t *testing.T) {
	p := &drainProbe{started: make(chan struct{}), release: make(chan struct{}), finished: make(chan struct{})}
	worker := task.NewLocalAsyncWorker(p, p, []task.LocalAsyncExecutor{p}, p)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopped := make(chan struct{})
	go func() { runLocalAsyncWorker(ctx,ctx,worker); close(stopped) }()
	select {
	case <-p.started:
	case <-time.After(2 * time.Second):
		t.Fatal("no start")
	}
	cancel()
	select {
	case <-stopped:
		t.Error("worker loop returned before its in-flight executor finished cancellation cleanup")
	case <-time.After(100 * time.Millisecond):
	}
	close(p.release)
	select {
	case <-p.finished:
	case <-time.After(2 * time.Second):
		t.Fatal("no exit")
	}
	<-stopped
}
