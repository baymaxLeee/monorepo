package bootstrap

import (
	"os"
	"testing"
)

func TestLoadDefaultUserTokenLimit(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("ENVIRONMENT", "development")
	const key = "AI_GATEWAY_DEFAULT_USER_TOKEN_LIMIT"
	t.Setenv(key, "0")
	config, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if config.DefaultUserTokenLimit != 0 {
		t.Fatalf("explicit zero limit = %d, want 0", config.DefaultUserTokenLimit)
	}
	t.Setenv(key, "-1")
	if _, err := Load(); err == nil {
		t.Fatal("expected negative token limit to be rejected")
	}
	if err := os.Unsetenv(key); err != nil {
		t.Fatal(err)
	}
	config, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if config.DefaultUserTokenLimit != 100_000_000 {
		t.Fatalf("default monthly token limit = %d, want 100000000", config.DefaultUserTokenLimit)
	}
}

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
