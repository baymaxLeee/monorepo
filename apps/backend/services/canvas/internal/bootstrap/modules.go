package bootstrap

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/example/monorepo/httpserver-go/lifecycle"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

func buildHost(role processRole, cfg Config, db *persistencetransaction.Store, pool *pgxpool.Pool, redisClient *redis.Client, conns *connections) (*lifecycle.Host, error) {
	tasks := buildTasks(db)
	assetsMod := buildAssets(cfg, db, conns, tasks)
	projects := buildProjectServices(db, redisClient, conns)
	graph := buildGraph(db)
	archives := buildArchives(db, tasks, assetsMod, graph)
	images, err := buildImages(db, tasks, assetsMod, projects, graph)
	if err != nil {
		return nil, err
	}
	generation := buildGeneration(db, tasks, assetsMod, projects, graph, images)
	canvasMod := buildCanvas(db, redisClient, tasks, assetsMod, projects, graph, images, generation)
	resources := buildResources(db, assetsMod, projects, graph, images)
	projectMod := buildProject(db, tasks, assetsMod, projects, canvasMod, resources)
	host := &lifecycle.Host{HTTP: &http.Server{Addr: ":" + cfg.Port, ReadHeaderTimeout: 10 * time.Second}, WorkGrace: claimGrace, ShutdownTimeout: claimGrace + 5*time.Second}
	switch role {
	case roleServer:
		host.HTTP.Handler = buildServer(cfg, db, pool, redisClient, conns, assetsMod, projects, graph, archives, images, generation, canvasMod, resources, projectMod)
	case roleWorker:
		host.HTTP.Handler = workerHealth(pool, redisClient)
		host.Workers, host.ClaimWorkers, err = buildWorkers(db, tasks, assetsMod, projects, graph, archives, images, generation, canvasMod, projectMod)
		if err != nil {
			return nil, err
		}
	default:
		return nil, errors.New("unknown canvas role")
	}
	return host, nil
}

func workerHealth(pool *pgxpool.Pool, redisClient *redis.Client) http.Handler {
	workerMux := http.NewServeMux()
	workerMux.HandleFunc("/livez", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	workerMux.HandleFunc("/readyz", func(w http.ResponseWriter, request *http.Request) {
		readyCtx, readyCancel := context.WithTimeout(request.Context(), 3*time.Second)
		defer readyCancel()
		if err := errors.Join(pool.Ping(readyCtx), redisClient.Ping(readyCtx).Err()); err != nil {
			http.Error(w, `{"status":"degraded"}`, http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	return workerMux
}
