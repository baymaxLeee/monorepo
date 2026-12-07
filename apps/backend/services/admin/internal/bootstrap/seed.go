package bootstrap

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/example/monorepo/admin/internal/application"
	"github.com/example/monorepo/admin/internal/infrastructure/persistence"
	"github.com/example/monorepo/admin/seed"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/joho/godotenv"
)

func requiredSeedValue(name string) (string, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", fmt.Errorf("%s is required", name)
	}
	return value, nil
}

func seedValueOr(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

// RunSeed publishes the reviewed built-in plugins owned by Admin.
func RunSeed(ctx context.Context) error {
	_ = godotenv.Load()
	knowledgeURL, err := requiredSeedValue("KNOWLEDGE_SERVICE_URL")
	if err != nil {
		return err
	}
	canvasURL, err := requiredSeedValue("CANVAS_SERVICE_URL")
	if err != nil {
		return err
	}
	pool, err := pgxpool.New(ctx, "")
	if err != nil {
		return fmt.Errorf("open Admin seed database: %w", err)
	}
	defer pool.Close()
	plugins := application.NewAgentPluginService(persistence.AgentPluginRepository{Pool: pool}, nil, persistence.ErrorClassifier{})
	if err = seed.PublishPlugins(ctx, plugins, knowledgeURL, canvasURL); err != nil {
		return fmt.Errorf("publish built-in plugins: %w", err)
	}
	return nil
}
