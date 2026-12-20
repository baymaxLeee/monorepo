package bootstrap

import (
	"strings"
	"testing"
)

var deployedEnvironment = map[string]string{
	"ENVIRONMENT":             "single-vps",
	"POSTGRES_HOST":           "postgres",
	"POSTGRES_USER":           "canvas",
	"POSTGRES_PASSWORD":       "test-password",
	"POSTGRES_DATABASE":       "canvas",
	"REDIS_URL":               "redis://redis:6379/3",
	"RUNTIME_SERVICE_URL":     "http://runtime:8015",
	"PUBLIC_GATEWAY_URL":      "http://example.test:8080",
	"IAM_RPC_TARGET":          "iam:9002",
	"ADMIN_RPC_TARGET":        "admin:9001",
	"AI_GATEWAY_RPC_TARGET":   "ai-gateway:9017",
	"STORAGE_RPC_TARGET":      "asset:9013",
	"INTERNAL_API_TOKEN":      "strong-canvas-internal-token-value",
	"INTERNAL_SERVICE_TOKENS": `{"runtime":"strong-runtime-internal-token-value"}`,
}

func setDeployedEnvironment(t *testing.T) {
	t.Helper()
	for key, value := range deployedEnvironment {
		t.Setenv(key, value)
	}
}

func TestLoadDevelopmentDefaults(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	for key := range deployedEnvironment {
		if key != "ENVIRONMENT" {
			t.Setenv(key, "")
		}
	}

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.PublicGatewayURL != "http://localhost:8000" || cfg.RedisURL != "redis://localhost:6379/0" || cfg.RuntimeCallerToken != developmentRuntimeCallerToken {
		t.Fatalf("unexpected development defaults: %+v", cfg)
	}
}

func TestLoadDeployedEnvironmentRequiresExplicitConfiguration(t *testing.T) {
	for key := range deployedEnvironment {
		if key == "ENVIRONMENT" {
			continue
		}
		t.Run(key, func(t *testing.T) {
			setDeployedEnvironment(t)
			t.Setenv(key, "")
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("Load() error = %v, want error naming %s", err, key)
			}
		})
	}
}

func TestLoadProductionRequiresHTTPSPublicGateway(t *testing.T) {
	setDeployedEnvironment(t)
	t.Setenv("ENVIRONMENT", "production")

	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "must use https") {
		t.Fatalf("Load() error = %v, want HTTPS requirement", err)
	}
}

func TestLoadDeployedEnvironmentRejectsDevelopmentCredentials(t *testing.T) {
	for key, value := range map[string]string{
		"POSTGRES_PASSWORD": "canvas",
	} {
		t.Run(key, func(t *testing.T) {
			setDeployedEnvironment(t)
			t.Setenv(key, value)
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), "non-development") {
				t.Fatalf("Load() error = %v, want development credential rejection", err)
			}
		})
	}
}

func TestLoadRejectsUnknownEnvironment(t *testing.T) {
	t.Setenv("ENVIRONMENT", "prod")

	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "unsupported ENVIRONMENT") {
		t.Fatalf("Load() error = %v, want unsupported environment", err)
	}
}
