package bootstrap

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	envconfig "github.com/caarlos0/env/v11"
)

type Config struct {
	KnowledgeGrantKey             string
	RPCPort                       int
	FeedbackURL, FeedbackPassword string
	Environment                   string
	Port                          int
	DatabaseURL                   string
	RuntimeURL                    string
	IAMRPCTarget                  string
	AdminRPCTarget                string
	AIGatewayRPCTarget            string
	RuntimeCallerToken            string
	InternalAPIToken              string
	ShutdownTimeout               time.Duration
}

func LoadConfig() (Config, error) {
	raw, err := envconfig.ParseAs[struct {
		KnowledgeGrantKey     string        `env:"KNOWLEDGE_MCP_GRANT_KEY" envDefault:"dev-knowledge-grant-key"`
		RPCPort               int           `env:"RPC_PORT" envDefault:"9009"`
		FeedbackURL           string        `env:"CLICKHOUSE_HTTP_URL"`
		FeedbackPassword      string        `env:"CHAT_FEEDBACK_CLICKHOUSE_PASSWORD"`
		Environment           string        `env:"ENVIRONMENT" envDefault:"development"`
		Port                  int           `env:"PORT" envDefault:"8009"`
		PostgresHost          string        `env:"POSTGRES_HOST" envDefault:"localhost"`
		PostgresPort          int           `env:"POSTGRES_PORT" envDefault:"5432"`
		PostgresUser          string        `env:"POSTGRES_USER" envDefault:"chat"`
		PostgresPassword      string        `env:"POSTGRES_PASSWORD" envDefault:"chat"`
		PostgresDatabase      string        `env:"POSTGRES_DATABASE" envDefault:"chat"`
		RuntimeURL            string        `env:"RUNTIME_SERVICE_URL" envDefault:"http://localhost:8015"`
		IAMRPCTarget          string        `env:"IAM_RPC_TARGET" envDefault:"localhost:9002"`
		AdminRPCTarget        string        `env:"ADMIN_RPC_TARGET" envDefault:"localhost:9001"`
		AIGatewayRPCTarget    string        `env:"AI_GATEWAY_RPC_TARGET" envDefault:"localhost:9017"`
		InternalServiceTokens string        `env:"INTERNAL_SERVICE_TOKENS" envDefault:"{\"runtime\":\"dev-runtime-internal-token\"}"`
		InternalAPIToken      string        `env:"INTERNAL_API_TOKEN" envDefault:"dev-chat-internal-token"`
		ShutdownTimeout       time.Duration `env:"SHUTDOWN_TIMEOUT" envDefault:"10s"`
	}]()
	if err != nil {
		return Config{}, fmt.Errorf("parse environment: %w", err)
	}
	if raw.RPCPort < 1 || raw.RPCPort > 65535 || raw.RPCPort == raw.Port {
		return Config{}, fmt.Errorf("RPC_PORT must be a valid port distinct from PORT")
	}
	environment := strings.TrimSpace(raw.Environment)
	if environment != "development" {
		value, exists := os.LookupEnv("INTERNAL_API_TOKEN")
		if !exists || len(value) < 32 || strings.HasPrefix(value, "dev-") {
			return Config{}, fmt.Errorf("deployed environment requires an explicit strong INTERNAL_API_TOKEN")
		}
	}
	if environment != "development" && (strings.TrimSpace(raw.IAMRPCTarget) == "" || strings.HasPrefix(raw.IAMRPCTarget, "localhost:")) {
		return Config{}, fmt.Errorf("IAM_RPC_TARGET must be configured outside development")
	}
	var callers map[string]string
	if err := json.Unmarshal([]byte(raw.InternalServiceTokens), &callers); err != nil || len(callers) != 1 || callers["runtime"] == "" || (environment != "development" && (len(callers["runtime"]) < 32 || strings.HasPrefix(callers["runtime"], "dev-"))) {
		return Config{}, fmt.Errorf("INTERNAL_SERVICE_TOKENS must configure the Runtime caller")
	}
	if strings.TrimSpace(raw.KnowledgeGrantKey) == "" || raw.KnowledgeGrantKey == raw.InternalAPIToken || raw.KnowledgeGrantKey == callers["runtime"] || (environment != "development" && (len(raw.KnowledgeGrantKey) < 32 || strings.HasPrefix(raw.KnowledgeGrantKey, "dev-"))) {
		return Config{}, fmt.Errorf("KNOWLEDGE_MCP_GRANT_KEY must be a distinct resource credential")
	}
	return Config{
		KnowledgeGrantKey: raw.KnowledgeGrantKey,
		FeedbackURL:       raw.FeedbackURL, FeedbackPassword: raw.FeedbackPassword,
		Environment: environment, Port: raw.Port, RPCPort: raw.RPCPort,
		DatabaseURL: fmt.Sprintf("postgres://%s:%s@%s:%d/%s",
			url.QueryEscape(raw.PostgresUser), url.QueryEscape(raw.PostgresPassword), raw.PostgresHost,
			raw.PostgresPort, url.PathEscape(raw.PostgresDatabase)),
		RuntimeURL: raw.RuntimeURL, IAMRPCTarget: raw.IAMRPCTarget, AdminRPCTarget: raw.AdminRPCTarget, AIGatewayRPCTarget: raw.AIGatewayRPCTarget,
		RuntimeCallerToken: callers["runtime"], InternalAPIToken: raw.InternalAPIToken, ShutdownTimeout: raw.ShutdownTimeout,
	}, nil
}
