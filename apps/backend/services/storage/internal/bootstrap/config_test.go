package bootstrap

import (
	"maps"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/joho/godotenv"
)

func TestDeliveryConfiguration(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("STORAGE_DELIVERY_URL_TTL", "")
	t.Setenv("REDIS_URL", "redis://cache.example:6379/2")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DeliveryURLTTL != 6*time.Hour || cfg.RedisURL != "redis://cache.example:6379/2" {
		t.Fatalf("delivery config: ttl=%v redis=%s", cfg.DeliveryURLTTL, cfg.RedisURL)
	}
	for _, value := range []string{"0", "-1h", "invalid"} {
		t.Setenv("STORAGE_DELIVERY_URL_TTL", value)
		if _, err := Load(); err == nil {
			t.Fatalf("accepted invalid ttl %q", value)
		}
	}
}

func TestDevelopmentDatabaseIdentityDefaultsToStorage(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("POSTGRES_USER", "")
	t.Setenv("POSTGRES_PASSWORD", "")
	t.Setenv("POSTGRES_DATABASE", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"user=storage", "password=storage", "dbname=storage"} {
		if !strings.Contains(cfg.DatabaseURL, expected) {
			t.Fatalf("database URL %q does not contain %q", cfg.DatabaseURL, expected)
		}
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
		`{`,
		`{"runtime":"r"}`,
		`{"admin":"a","canvas":"c","knowledge":"k","runtime":"r"}`,
		`{"admin":"a","canvas":"c","knowledge":"k","runtime":"r","other":"o"}`,
		`{"admin":"a","canvas":"c","knowledge":"k","runtime":"r","tools":""}`,
	} {
		t.Setenv("INTERNAL_SERVICE_TOKENS", value)
		if _, err := Load(); err == nil {
			t.Fatal("accepted an incomplete or invalid caller map")
		}
	}
}

func TestDeploymentRequiresStrongInternalServiceCredentials(t *testing.T) {
	t.Setenv("ENVIRONMENT", "single-vps")
	t.Setenv("POSTGRES_PASSWORD", "deployment-storage-password")
	t.Setenv("STORAGE_DATA_DIR", "/var/lib/storage")
	t.Setenv("STORAGE_SIGNING_KEY", strings.Repeat("k", 32))
	t.Setenv("INTERNAL_SERVICE_TOKENS", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "INTERNAL_SERVICE_TOKENS is required") {
		t.Fatalf("missing internal service credentials error = %v", err)
	}

	strong := strings.Repeat("x", 32)
	t.Setenv("INTERNAL_SERVICE_TOKENS", `{"admin":"`+strong+`","canvas":"`+strong+`","knowledge":"`+strong+`","runtime":"`+strong+`","tools":"`+strong+`"}`)
	if _, err := Load(); err != nil {
		t.Fatalf("valid deployment configuration: %v", err)
	}
}
