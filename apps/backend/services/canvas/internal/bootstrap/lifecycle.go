package bootstrap

import (
	"context"
	"time"

	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/observability-go"
	"github.com/redis/go-redis/v9"
)

func RunServer(ctx context.Context) error { return run(ctx, roleServer) }

func RunWorker(ctx context.Context) error { return run(ctx, roleWorker) }

func run(ctx context.Context, role processRole) error {
	cfg, err := loadConfig(role)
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
	conns, err := connectRPC(ctx, cfg)
	if err != nil {
		return err
	}
	defer conns.Close()
	host, err := buildHost(role, cfg, db, pool, redisClient, conns)
	if err != nil {
		return err
	}
	return host.Run(ctx)
}
