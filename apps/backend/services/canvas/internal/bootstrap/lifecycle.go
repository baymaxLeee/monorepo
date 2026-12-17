package bootstrap

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/observability-go"
	"github.com/redis/go-redis/v9"
)

func RunServer(ctx context.Context) error { return run(ctx, roleServer) }

func RunWorker(ctx context.Context) error { return run(ctx, roleWorker) }

func run(ctx context.Context, role processRole) error {
	cfg, err := Load()
	if err != nil {
		return err
	}
	serviceName := "canvas"
	if role == roleWorker {
		serviceName = "canvas-worker"
	}
	shutdownTelemetry, err := observability.Configure(context.Background(), serviceName)
	if err != nil {
		return err
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdownTelemetry(shutdown)
	}()
	pool, err := Connect(ctx, cfg)
	if err != nil {
		return err
	}
	defer pool.Close()
	db := transaction.New(pool)
	redisOptions, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return err
	}
	redisClient := redis.NewClient(redisOptions)
	defer redisClient.Close()
	if err = redisClient.Ping(ctx).Err(); err != nil {
		return err
	}
	var modules lifecycle
	defer modules.closeAdapters()
	handler, err := buildModules(ctx, role, cfg, db, pool, redisClient, &modules)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", ":"+cfg.Port)
	if err != nil {
		return err
	}
	return modules.serve(ctx, listener, handler, 20*time.Second, 5*time.Second)
}

// Registration has no side effects. Start workers only after all adapters and the listener are ready.
type lifecycle struct {
	workers  []func(admission, work context.Context)
	adapters []io.Closer
}

func (l *lifecycle) background(run func(context.Context)) {
	l.workers = append(l.workers, func(admission, _ context.Context) { run(admission) })
}

func (l *lifecycle) closeAdapters() {
	for i := len(l.adapters) - 1; i >= 0; i-- {
		if err := l.adapters[i].Close(); err != nil {
			slog.Warn("close Canvas adapter", "error", err)
		}
	}
}

func (l *lifecycle) serve(ctx context.Context, listener net.Listener, handler http.Handler, grace, cleanup time.Duration) error {
	admission, stop := context.WithCancel(ctx)
	defer stop()
	work, cancelWork := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelWork()
	server := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if admission.Err() != nil && r.URL.Path != "/livez" {
				http.Error(w, "draining", http.StatusServiceUnavailable)
				return
			}
			handler.ServeHTTP(w, r)
		}),
		BaseContext:       func(net.Listener) context.Context { return work },
		ReadHeaderTimeout: 10 * time.Second,
	}
	var workers sync.WaitGroup
	for _, run := range l.workers {
		workers.Go(func() { run(admission, work) })
	}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	var serveErr error
	select {
	case serveErr = <-done:
		if errors.Is(serveErr, http.ErrServerClosed) {
			serveErr = nil
		}
	case <-ctx.Done():
	}
	stop()
	force := time.AfterFunc(grace, cancelWork)
	defer force.Stop()
	shutdown, cancel := context.WithTimeout(context.Background(), grace+cleanup)
	defer cancel()
	joined := make(chan struct{})
	go func() { workers.Wait(); close(joined) }()
	httpErr := server.Shutdown(shutdown)
	if httpErr != nil {
		_ = server.Close()
	}
	select {
	case <-joined:
		return errors.Join(serveErr, httpErr)
	case <-shutdown.Done():
		return errors.Join(serveErr, httpErr, errors.New("Canvas workers did not drain before shutdown"), shutdown.Err())
	}
}
