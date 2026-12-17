package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/example/monorepo/httpserver-go/lifecycle"

	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"github.com/example/monorepo/observability-go"
	httpapi "github.com/example/monorepo/storage/internal/api/http"
	rpcapi "github.com/example/monorepo/storage/internal/api/rpc"
	"github.com/example/monorepo/storage/internal/application"
	"github.com/example/monorepo/storage/internal/infrastructure/deliverycache"
	"github.com/example/monorepo/storage/internal/infrastructure/persistence"
	"github.com/example/monorepo/storage/internal/infrastructure/storage"
)

type utcClock struct{}

func (utcClock) Now() time.Time { return time.Now().UTC() }

func Run(ctx context.Context) error {
	cfg, err := Load()
	if err != nil {
		return err
	}
	shutdownTelemetry, err := observability.Configure(ctx, "storage")
	if err != nil {
		return fmt.Errorf("configure telemetry: %w", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdownTelemetry(shutdownCtx)
	}()
	connectCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	repository, err := persistence.Connect(connectCtx, cfg.DatabaseURL)
	cancel()
	if err != nil {
		return err
	}
	defer repository.Close()
	filesystem, err := storage.NewFilesystem(cfg.DataDir)
	if err != nil {
		return err
	}
	cache, err := deliverycache.New(cfg.RedisURL)
	if err != nil {
		return err
	}
	defer cache.Close()
	clock := utcClock{}
	service := application.NewService(repository, filesystem, clock, cfg.MaxUploadBytes)
	delivery := application.NewDeliveryService(service, cfg.SigningKey, cfg.DeliveryURLTTL, cache)
	collector := application.NewCollector(repository, filesystem, clock, cfg.CandidateAge, cfg.Retention)
	readiness := func(ctx context.Context) error {
		return errors.Join(repository.Ping(ctx), filesystem.Healthy(ctx, cfg.MinFreeBytes))
	}
	server := &http.Server{
		Addr: ":" + cfg.Port,
		Handler: httpapi.NewRouter(service, readiness, cfg.MaxUploadBytes, httpapi.RouterOptions{
			DeliverySigningKey: cfg.SigningKey,
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       0,
		WriteTimeout:      0,
		IdleTimeout:       120 * time.Second,
	}
	rpcServer := innerruntime.NewServer(innerruntime.ServerOptions{Authenticator: innerruntime.TokenAuthenticator(cfg.InternalServiceTokens), Authorizer: rpcapi.Authorizer()})
	rpcapi.Register(rpcServer, service, delivery, func(session application.UploadSession) string {
		return httpapi.UploadSessionURL(cfg.SigningKey, session)
	})

	return (lifecycle.Host{HTTP: server, ShutdownTimeout: 30 * time.Second, RPC: rpcServer, RPCAddr: ":" + cfg.RPCPort, Workers: []lifecycle.Worker{func(ctx context.Context) { runCollector(ctx, collector, cfg.GCInterval) }}}).Run(ctx)
}

func runCollector(ctx context.Context, collector *application.Collector, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := collector.Run(ctx, 100); err != nil && ctx.Err() == nil {
			slog.Error("storage lifecycle collection failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
