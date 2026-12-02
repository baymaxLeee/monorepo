package bootstrap

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/example/monorepo/admin/internal/application"
	admincrypto "github.com/example/monorepo/admin/internal/infrastructure/crypto"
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

// RunSeed publishes the reviewed built-in plugins and reconciles the model
// provider baseline in one Admin-owned process.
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
	adminSecretKey, err := requiredSeedValue("ADMIN_SECRET_KEY")
	if err != nil {
		return err
	}
	arkAPIKey, err := requiredSeedValue("ARK_API_KEY")
	if err != nil {
		return err
	}

	pool, err := pgxpool.New(ctx, "")
	if err != nil {
		return fmt.Errorf("open Admin seed database: %w", err)
	}
	defer pool.Close()
	errors := persistence.ErrorClassifier{}
	plugins := application.NewAgentPluginService(persistence.AgentPluginRepository{Pool: pool}, nil, errors)
	if err = seed.PublishPlugins(ctx, plugins, knowledgeURL, canvasURL); err != nil {
		return fmt.Errorf("publish built-in plugins: %w", err)
	}
	keys, err := admincrypto.NewSecretBox(adminSecretKey)
	if err != nil {
		return err
	}
	providers := application.ProviderService{Repository: persistence.ProviderRepository{Pool: pool}, Keys: keys, Errors: errors}
	actor := application.Actor{
		UserID: seedValueOr("SUPER_ADMIN_ID", "demo-super-admin"), TenantID: "system-tenant",
		WorkspaceID: seedValueOr("GUEST_WORKSPACE_ID", "guest-org"),
	}
	if err = providers.ReconcileSystemSeeds(ctx, actor, seed.Providers(arkAPIKey)); err != nil {
		return fmt.Errorf("reconcile model providers: %w", err)
	}
	return nil
}
