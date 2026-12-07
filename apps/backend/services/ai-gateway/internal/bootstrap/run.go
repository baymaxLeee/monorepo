package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	httpapi "github.com/example/monorepo/ai-gateway/internal/api/http"
	rpcapi "github.com/example/monorepo/ai-gateway/internal/api/rpc"
	"github.com/example/monorepo/ai-gateway/internal/application"
	cryptoadapter "github.com/example/monorepo/ai-gateway/internal/infrastructure/crypto"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/persistence"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/providerhttp"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/providerprobe"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"github.com/example/monorepo/observability-go"
)

type utcClock struct{}

func (utcClock) Now() time.Time { return time.Now().UTC() }
func Run(ctx context.Context) error {
	cfg, err := Load()
	if err != nil {
		return err
	}
	shutdownTelemetry, err := observability.Configure(ctx, "ai-gateway")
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
	cipher, err := cryptoadapter.NewSecretBox(cfg.SecretKey)
	if err != nil {
		return err
	}
	clock := utcClock{}
	if err = repository.EnsureDefaultPolicy(ctx, cfg.DefaultUserTokenLimit, clock.Now()); err != nil {
		return fmt.Errorf("ensure default quota policy: %w", err)
	}
	if _, err = repository.ReconcileStaleAttempts(ctx, clock.Now().Add(-5*time.Minute), clock.Now(), 500); err != nil {
		return fmt.Errorf("reconcile stale AI provider attempts: %w", err)
	}
	reconcileCtx, stopReconcile := context.WithCancel(ctx)
	defer stopReconcile()
	go reconcileAttempts(reconcileCtx, repository, clock)
	service := &application.Service{Repository: repository, Cipher: cipher, Transport: providerhttp.NewClient(0), Clock: clock}
	providers := application.ProviderService{Repository: repository, Keys: cipher, Errors: persistence.ErrorClassifier{}, Probe: providerprobe.New()}
	server := &http.Server{Addr: ":" + cfg.Port, Handler: httpapi.New(service, providers, func(request *http.Request) error { return repository.Ping(request.Context()) }, func(caller, token string) bool { return authenticated(cfg.InternalServiceTokens, caller, token) }), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 0, WriteTimeout: 0, IdleTimeout: 120 * time.Second}
	rpcListener, err := net.Listen("tcp", ":"+cfg.RPCPort)
	if err != nil {
		return fmt.Errorf("listen on AI Gateway RPC port: %w", err)
	}
	rpcServer := innerruntime.NewServer(innerruntime.ServerOptions{Authenticator: innerruntime.TokenAuthenticator(cfg.InternalServiceTokens), Authorizer: rpcapi.Authorizer()})
	rpcapi.Register(rpcServer, providers, cfg.DataPlaneURL)
	errorsCh := make(chan error, 2)
	go func() {
		slog.Info("AI Gateway service starting", "port", cfg.Port, "environment", cfg.Environment)
		errorsCh <- server.ListenAndServe()
	}()
	go func() {
		slog.Info("AI Gateway RPC service starting", "port", cfg.RPCPort)
		errorsCh <- rpcServer.Serve(rpcListener)
	}()
	defer rpcServer.Stop()
	select {
	case err = <-errorsCh:
		if errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer shutdownCancel()
		httpErr := server.Shutdown(shutdownCtx)
		stopped := make(chan struct{})
		go func() { rpcServer.GracefulStop(); close(stopped) }()
		select {
		case <-stopped:
		case <-shutdownCtx.Done():
			rpcServer.Stop()
		}
		return httpErr
	}
}

func reconcileAttempts(ctx context.Context, repository application.AttemptReconciler, clock application.Clock) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := clock.Now()
			result, err := repository.ReconcileStaleAttempts(ctx, now.Add(-5*time.Minute), now, 500)
			if err != nil {
				slog.Error("AI Gateway attempt reconciliation failed", "error", err)
				continue
			}
			if result.ReleasedReserved > 0 || result.SettledCaptured > 0 {
				slog.Info("AI Gateway reconciled stale provider attempts", "released_reserved", result.ReleasedReserved, "settled_captured", result.SettledCaptured)
			}
		}
	}
}
