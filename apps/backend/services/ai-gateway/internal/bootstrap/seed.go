package bootstrap

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/example/monorepo/ai-gateway/internal/application"
	cryptoadapter "github.com/example/monorepo/ai-gateway/internal/infrastructure/crypto"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/persistence"
	"github.com/example/monorepo/ai-gateway/seed"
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

func RunSeed(ctx context.Context) error {
	_ = godotenv.Load()
	secretKey, err := requiredSeedValue("AI_GATEWAY_SECRET_KEY")
	if err != nil {
		return err
	}
	arkAPIKey, err := requiredSeedValue("ARK_API_KEY")
	if err != nil {
		return err
	}
	pool, err := pgxpool.New(ctx, "")
	if err != nil {
		return fmt.Errorf("open AI Gateway seed database: %w", err)
	}
	defer pool.Close()
	repository := persistence.NewFromPool(pool)
	keys, err := cryptoadapter.NewSecretBox(secretKey)
	if err != nil {
		return err
	}
	providers := application.ProviderService{Repository: repository, Keys: keys, Errors: persistence.ErrorClassifier{}}
	actor := application.Actor{UserID: seedValueOr("SUPER_ADMIN_ID", "demo-super-admin"), TenantID: "system-tenant", WorkspaceID: seedValueOr("GUEST_WORKSPACE_ID", "guest-org")}
	if err = providers.ReconcileSystemSeeds(ctx, actor, seed.Providers(arkAPIKey)); err != nil {
		return fmt.Errorf("reconcile model providers: %w", err)
	}
	return nil
}
