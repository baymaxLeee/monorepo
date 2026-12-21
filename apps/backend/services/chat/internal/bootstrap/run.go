package bootstrap

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/example/monorepo/httpserver-go/lifecycle"

	"github.com/joho/godotenv"

	httpapi "github.com/example/monorepo/chat/internal/api/http"
	rpcapi "github.com/example/monorepo/chat/internal/api/rpc"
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
	iamConnection, err := innerruntime.DialContext(ctx, config.IAMRPCTarget, innerruntime.ClientOptions{Caller: "chat", Token: config.InternalAPIToken, DefaultTimeout: 30 * time.Second})
	if err != nil {
		return err
	}
	defer iamConnection.Close()
	host := sessionhost.Host{
		Runtime:      sessionhost.NewClient("chat", config.RuntimeURL, config.InternalAPIToken),
		Capabilities: sessionhost.NewCapabilityResolver("chat", adminConnection, aiGatewayConnection, iamConnection, map[string]string{"knowledge": config.KnowledgeGrantKey}),
	}
	service := application.NewService(repository, host, host.Capabilities)
	defer service.Close()
	if err := service.Ping(ctx); err != nil {
		return fmt.Errorf("check chat persistence readiness: %w", err)
	}

	var workers []lifecycle.Worker
	if config.FeedbackURL != "" {
		writer, err := analytics.NewFeedbackWriter(config.FeedbackURL, config.FeedbackPassword)
		if err != nil {
			return err
		}
		workers = append(workers, func(exportCtx context.Context) {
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
		})
	}
	server := &http.Server{
		Addr:              fmt.Sprintf(":%d", config.Port),
		Handler:           httpapi.New(service, host, config.RuntimeCallerToken),
		ReadHeaderTimeout: 10 * time.Second,
	}
	return (lifecycle.Host{HTTP: server, RPC: rpcapi.New(service, config.RuntimeCallerToken), RPCAddr: fmt.Sprintf(":%d", config.RPCPort), ShutdownTimeout: config.ShutdownTimeout, Workers: workers}).Run(ctx)
}
