package bootstrap

import (
	"maps"
	"os"
	"testing"

	"github.com/joho/godotenv"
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

func TestDevelopmentCallerCredentialsMatchExample(t *testing.T) {
	example, err := godotenv.Read("../../.env.example")
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("INTERNAL_SERVICE_TOKENS", example["INTERNAL_SERVICE_TOKENS"])
	configured, err := Load()
	if err != nil {
		t.Fatalf("load caller credentials from .env.example: %v", err)
	}
	if configured.InternalServiceTokens["tools"] == "" {
		t.Fatal("missing Tools caller credential")
	}
	if err := os.Unsetenv("INTERNAL_SERVICE_TOKENS"); err != nil {
		t.Fatal(err)
	}
	defaults, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(configured.InternalServiceTokens, defaults.InternalServiceTokens) {
		t.Fatal("development caller defaults differ from .env.example")
	}
}

func TestLoadRejectsInvalidCallerMap(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("ENVIRONMENT", "development")
	for _, value := range []string{
		`{"admin":"a","canvas":"c","chat":"h","knowledge":"k","tools":"t"}`,
		`{"admin":"a","canvas":"c","chat":"h","gateway":"g","knowledge":"k"}`,
		`{"admin":"a","canvas":"c","chat":"h","gateway":"g","knowledge":"k","other":"o"}`,
		`{"admin":"a","canvas":"c","chat":"h","gateway":"g","knowledge":"k","tools":""}`,
	} {
		t.Setenv("INTERNAL_SERVICE_TOKENS", value)
		if _, err := Load(); err == nil {
			t.Fatal("accepted an incomplete or invalid caller map")
		}
	}
}
