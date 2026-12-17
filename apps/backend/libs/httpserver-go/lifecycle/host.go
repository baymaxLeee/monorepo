// Package lifecycle owns the listeners and workers of one service role.
// Its caller owns the clients and pools those workers need until Run returns.
package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

type RPCServer interface {
	Serve(net.Listener) error
	GracefulStop()
	Stop()
}

type Worker func(context.Context)

// ClaimWorker stops taking new work on admission cancellation. Tasks already
// admitted share the HTTP drain window before their work context is cancelled.
type ClaimWorker func(admission, work context.Context)

type Host struct {
	HTTP            *http.Server
	RPC             RPCServer
	RPCAddr         string
	Workers         []Worker
	ClaimWorkers    []ClaimWorker
	WorkGrace       time.Duration
	ShutdownTimeout time.Duration
}

// Run binds all listeners before admitting work. A listener failure triggers
// the same shutdown sequence as a termination signal.
func (h Host) Run(ctx context.Context) error {
	if h.HTTP == nil || h.WorkGrace < 0 || h.WorkGrace >= h.ShutdownTimeout || (len(h.ClaimWorkers) > 0 && h.WorkGrace == 0) || (h.RPC == nil) != (h.RPCAddr == "") {
		return errors.New("invalid service host configuration")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var lc net.ListenConfig
	listener, err := lc.Listen(ctx, "tcp", h.HTTP.Addr)
	if err != nil {
		return fmt.Errorf("listen HTTP: %w", err)
	}
	defer listener.Close() //nolint:errcheck
	var rpc net.Listener
	if h.RPC != nil {
		rpc, err = lc.Listen(ctx, "tcp", h.RPCAddr)
		if err != nil {
			return fmt.Errorf("listen RPC: %w", err)
		}
		defer rpc.Close() //nolint:errcheck
	}
	slog.InfoContext(ctx, "service listening", "http", listener.Addr(), "rpc", h.RPCAddr)
	workers, stop := context.WithCancel(ctx)
	defer stop()
	work, cancelWork := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelWork()
	if h.WorkGrace > 0 {
		handler := h.HTTP.Handler
		if handler == nil {
			handler = http.DefaultServeMux
		}
		h.HTTP.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if workers.Err() != nil && r.URL.Path != "/livez" {
				http.Error(w, "draining", http.StatusServiceUnavailable)
				return
			}
			handler.ServeHTTP(w, r)
		})
		h.HTTP.BaseContext = func(net.Listener) context.Context { return work }
	}
	for _, claim := range h.ClaimWorkers {
		h.Workers = append(h.Workers, func(admission context.Context) { claim(admission, work) })
	}
	exits := make(chan error, len(h.Workers)+2)
	var running sync.WaitGroup
	running.Go(func() { exits <- h.HTTP.Serve(listener) })
	if h.RPC != nil {
		running.Go(func() { exits <- h.RPC.Serve(rpc) })
	}
	for index, worker := range h.Workers {
		running.Go(func() {
			worker(workers)
			if workers.Err() == nil {
				exits <- fmt.Errorf("worker %d exited before shutdown", index)
			}
		})
	}
	select {
	case <-ctx.Done():
	case err = <-exits:
		if errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
			err = nil
		}
	}
	stop()
	if h.WorkGrace > 0 {
		force := time.AfterFunc(h.WorkGrace, cancelWork)
		defer force.Stop()
	}
	drain, cancel := context.WithTimeout(context.WithoutCancel(ctx), h.ShutdownTimeout)
	defer cancel()
	if h.RPC != nil {
		running.Go(h.RPC.GracefulStop)
	}
	drained := make(chan struct{})
	go func() { running.Wait(); close(drained) }()
	err = errors.Join(err, h.HTTP.Shutdown(drain))
	select {
	case <-drained:
	case <-drain.Done():
		err = errors.Join(err, drain.Err())
	}
	if drain.Err() != nil {
		if h.RPC != nil {
			h.RPC.Stop()
		}
		err = errors.Join(err, h.HTTP.Close())
	}
	return err
}
