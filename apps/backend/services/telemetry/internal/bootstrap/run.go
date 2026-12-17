package bootstrap

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/example/monorepo/httpserver-go/lifecycle"

	"github.com/example/monorepo/observability-go"
	httpapi "github.com/example/monorepo/telemetry/internal/api/http"
	"github.com/example/monorepo/telemetry/internal/application"
	"github.com/example/monorepo/telemetry/internal/infrastructure/clickhouse"
	"github.com/example/monorepo/telemetry/internal/infrastructure/persistence"
)

func Run(ctx context.Context) error {
	config, err := Load()
	if err != nil {
		return err
	}
	shutdownTelemetry, err := observability.Configure(ctx, "telemetry")
	if err != nil {
		return fmt.Errorf("configure telemetry tracing: %w", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdownTelemetry(shutdownCtx)
	}()

	repository, err := persistence.Open(ctx, config.DatabaseURL, config.Environment)
	if err != nil {
		return err
	}
	defer repository.Close()
	traceStore := clickhouse.New(config.ClickHouseHTTPURL, config.ClickHouseUser, config.ClickHousePassword)
	service := application.NewService(repository, traceStore, config.Environment, config.OTELExporterEndpoint, config.SampleRatePerform, config.SampleRateEvent)
	server := &http.Server{Addr: ":" + config.Port, Handler: httpapi.New(service), ReadHeaderTimeout: 10 * time.Second}

	return (lifecycle.Host{HTTP: server, ShutdownTimeout: 10 * time.Second}).Run(ctx)
}
