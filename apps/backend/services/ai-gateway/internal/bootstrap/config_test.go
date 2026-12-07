package bootstrap

import (
	"os"
	"testing"
)

func TestLoadDevelopmentCallerMapIncludesAuthenticatedManagementGateway(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("ENVIRONMENT", "development")
	_ = os.Unsetenv("INTERNAL_SERVICE_TOKENS")
	config, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if config.InternalServiceTokens["gateway"] != "dev-gateway-internal-token" || len(config.InternalServiceTokens) != 5 {
		t.Fatalf("caller map = %#v", config.InternalServiceTokens)
	}
}

func TestLoadRejectsCallerMapWithoutManagementGateway(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("INTERNAL_SERVICE_TOKENS", `{"admin":"a","canvas":"c","chat":"h","knowledge":"k"}`)
	if _, err := Load(); err == nil {
		t.Fatal("expected incomplete caller map to be rejected")
	}
}
