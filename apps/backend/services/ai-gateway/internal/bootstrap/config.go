package bootstrap

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	envconfig "github.com/caarlos0/env/v11"
	"github.com/joho/godotenv"
)

type Config struct {
	Environment, Port, RPCPort, DataPlaneURL, DatabaseURL, SecretKey string
	DefaultUserTokenLimit                                            int64
	InternalServiceTokens                                            map[string]string
}

func Load() (Config, error) {
	_ = godotenv.Load()
	raw, err := envconfig.ParseAs[struct {
		Environment           string `env:"ENVIRONMENT" envDefault:"development"`
		Port                  string `env:"PORT" envDefault:"8017"`
		RPCPort               string `env:"RPC_PORT" envDefault:"9017"`
		DataPlaneURL          string `env:"AI_GATEWAY_INTERNAL_URL" envDefault:"http://localhost:8017"`
		PostgresHost          string `env:"POSTGRES_HOST" envDefault:"localhost"`
		PostgresPort          string `env:"POSTGRES_PORT" envDefault:"5432"`
		PostgresUser          string `env:"POSTGRES_USER" envDefault:"ai_gateway"`
		Password              string `env:"POSTGRES_PASSWORD" envDefault:"ai_gateway"`
		Database              string `env:"POSTGRES_DATABASE" envDefault:"ai_gateway"`
		SSLMode               string `env:"POSTGRES_SSLMODE" envDefault:"disable"`
		SecretKey             string `env:"AI_GATEWAY_SECRET_KEY" envDefault:"MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="`
		DefaultUserTokenLimit int64  `env:"AI_GATEWAY_DEFAULT_USER_TOKEN_LIMIT" envDefault:"100000000"`
		InternalServiceTokens string `env:"INTERNAL_SERVICE_TOKENS" envDefault:"{\"admin\":\"dev-admin-internal-token\",\"canvas\":\"dev-canvas-internal-token\",\"chat\":\"dev-chat-internal-token\",\"gateway\":\"dev-gateway-internal-token\",\"knowledge\":\"dev-knowledge-internal-token\",\"tools\":\"dev-tools-internal-token\"}"`
	}]()
	if err != nil {
		return Config{}, fmt.Errorf("parse environment: %w", err)
	}
	if raw.Environment != "development" && raw.Environment != "staging" && raw.Environment != "single-vps" && raw.Environment != "production" {
		return Config{}, fmt.Errorf("unsupported ENVIRONMENT %q", raw.Environment)
	}
	if raw.DefaultUserTokenLimit < 0 {
		return Config{}, fmt.Errorf("AI_GATEWAY_DEFAULT_USER_TOKEN_LIMIT must not be negative")
	}
	deployed := raw.Environment != "development"
	if deployed {
		for _, key := range []string{"POSTGRES_PASSWORD", "AI_GATEWAY_SECRET_KEY", "AI_GATEWAY_DEFAULT_USER_TOKEN_LIMIT", "INTERNAL_SERVICE_TOKENS"} {
			if value, ok := os.LookupEnv(key); !ok || strings.TrimSpace(value) == "" {
				return Config{}, fmt.Errorf("%s is required outside development", key)
			}
		}
	}
	var tokens map[string]string
	if err = json.Unmarshal([]byte(raw.InternalServiceTokens), &tokens); err != nil {
		return Config{}, fmt.Errorf("INTERNAL_SERVICE_TOKENS must be a JSON object")
	}
	expected := []string{"admin", "canvas", "chat", "gateway", "knowledge", "tools"}
	if len(tokens) != len(expected) {
		return Config{}, fmt.Errorf("INTERNAL_SERVICE_TOKENS must define exactly %s", strings.Join(expected, ", "))
	}
	for _, caller := range expected {
		token := tokens[caller]
		if token == "" || deployed && (len(token) < 32 || strings.HasPrefix(token, "dev-")) {
			return Config{}, fmt.Errorf("INTERNAL_SERVICE_TOKENS contains an invalid %s credential", caller)
		}
	}
	if !strings.HasPrefix(raw.DataPlaneURL, "http://") && !strings.HasPrefix(raw.DataPlaneURL, "https://") {
		return Config{}, fmt.Errorf("AI_GATEWAY_INTERNAL_URL must be an HTTP URL")
	}
	return Config{Environment: raw.Environment, Port: raw.Port, RPCPort: raw.RPCPort, DataPlaneURL: strings.TrimRight(raw.DataPlaneURL, "/"), DatabaseURL: fmt.Sprintf("host=%s port=%s user=%s password=%s dbname=%s sslmode=%s", raw.PostgresHost, raw.PostgresPort, raw.PostgresUser, raw.Password, raw.Database, raw.SSLMode), SecretKey: raw.SecretKey, DefaultUserTokenLimit: raw.DefaultUserTokenLimit, InternalServiceTokens: tokens}, nil
}
func authenticated(tokens map[string]string, caller, token string) bool {
	expected, ok := tokens[caller]
	return ok && subtle.ConstantTimeCompare([]byte(expected), []byte(token)) == 1
}
