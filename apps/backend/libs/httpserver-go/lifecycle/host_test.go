package lifecycle

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func host(workers ...Worker) Host {
	return Host{HTTP: &http.Server{Addr: "127.0.0.1:0", ReadHeaderTimeout: time.Second}, Workers: workers, ShutdownTimeout: time.Second}
}
func TestShutdownWaitsForAllWorkers(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	finished := make(chan struct{})
	h := host(func(ctx context.Context) { <-ctx.Done(); close(finished) }, func(context.Context) { cancel() })
	if err := h.Run(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-finished:
	default:
		t.Fatal("worker still running")
	}
}
func TestWorkerExitStopsSiblings(t *testing.T) {
	done := make(chan struct{})
	h := host(func(context.Context) {}, func(ctx context.Context) { <-ctx.Done(); close(done) })
	if err := h.Run(t.Context()); err == nil || !strings.Contains(err.Error(), "worker") {
		t.Fatalf("exit: %v", err)
	}
	select {
	case <-done:
	default:
		t.Fatal("worker did not stop")
	}
}
func TestBindFailureStartsNoWorker(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	h := host(func(context.Context) { t.Error("started on a partial bind") })
	h.HTTP.Addr = listener.Addr().String()
	if err = h.Run(t.Context()); err == nil {
		t.Fatal("no bind failure")
	}
}
func TestShutdownDeadline(t *testing.T) {
	blocked := make(chan struct{})
	defer close(blocked)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	h := host(func(context.Context) { cancel(); <-blocked })
	h.ShutdownTimeout = 20 * time.Millisecond
	if err := h.Run(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown returned %v", err)
	}
}
