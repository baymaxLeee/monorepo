package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/joho/godotenv"

	httpapi "github.com/example/monorepo/chat/internal/api/http"
	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/chat/internal/infrastructure/analytics"
	"github.com/example/monorepo/chat/internal/infrastructure/persistence"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"github.com/example/monorepo/inner-api-go/sessionhost"
	"github.com/example/monorepo/observability-go"
)

func Run(ctx context.Context) error {
	_ = godotenv.Load()
	config, err := LoadConfig()
	if err != nil {
		return err
	}
	shutdownTelemetry, err := observability.Configure(ctx, "chat")
	if err != nil {
		return fmt.Errorf("configure telemetry tracing: %w", err)
	}
	defer func() {
		shutdownContext, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdownTelemetry(shutdownContext)
	}()
	repository, err := persistence.Open(ctx, config.DatabaseURL)
	if err != nil {
		return err
	}
	adminConnection, err := innerruntime.DialContext(ctx, config.AdminRPCTarget, innerruntime.ClientOptions{
		Caller: "chat", Token: config.InternalAPIToken, DefaultTimeout: 30 * time.Second,
	})
	if err != nil {
		return err
	}
	defer adminConnection.Close()
	aiGatewayConnection, err := innerruntime.DialContext(ctx, config.AIGatewayRPCTarget, innerruntime.ClientOptions{
		Caller: "chat", Token: config.InternalAPIToken, DefaultTimeout: 30 * time.Second,
	})
	if err != nil {
		return err
	}
	defer aiGatewayConnection.Close()
	host := sessionhost.Host{
		Runtime:      sessionhost.NewClient("chat", config.RuntimeURL, config.InternalAPIToken),
		Capabilities: sessionhost.NewCapabilityResolver("chat", adminConnection, aiGatewayConnection),
	}
	service := application.NewService(repository, host, host.Capabilities)
	defer service.Close()
	if err := service.Ping(ctx); err != nil {
		return fmt.Errorf("check chat persistence readiness: %w", err)
	}

	if config.FeedbackURL != "" {
		writer, err := analytics.NewFeedbackWriter(config.FeedbackURL, config.FeedbackPassword)
		if err != nil {
			return err
		}
		exportCtx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			for exportCtx.Err() == nil {
				n, err := repository.ExportFeedback(exportCtx, writer.Write)
				if err != nil && exportCtx.Err() == nil {
					slog.WarnContext(exportCtx, "feedback delivery pending", "error", err)
				}
				if err == nil && n > 0 {
					continue
				}
				select {
				case <-exportCtx.Done():
					return
				case <-time.After(5 * time.Second):
				}
			}
		}()
		defer func() { stop(); <-done }()
	}

	server := &http.Server{
		Addr:              fmt.Sprintf(":%d", config.Port),
		Handler:           httpapi.New(service, host, config.RuntimeCallerToken),
		ReadHeaderTimeout: 10 * time.Second,
	}
	serverErrors := make(chan error, 1)
	go func() {
		slog.Info("chat listening", "port", config.Port)
		serverErrors <- server.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
		shutdownContext, cancel := context.WithTimeout(context.Background(), config.ShutdownTimeout)
		defer cancel()
		return server.Shutdown(shutdownContext)
	case err := <-serverErrors:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
