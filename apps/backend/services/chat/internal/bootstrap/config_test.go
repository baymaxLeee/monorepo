package bootstrap

import (
	"strings"
	"testing"
)

func TestLoadConfigRequiresStrongWorkloadCredentialOutsideDevelopment(t *testing.T) {
	t.Setenv("ENVIRONMENT", "single-vps")
	t.Setenv("INTERNAL_API_TOKEN", "dev-chat-internal-token")
	if _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "INTERNAL_API_TOKEN") {
		t.Fatalf("LoadConfig() error = %v, want workload credential rejection", err)
	}

	t.Setenv("INTERNAL_API_TOKEN", "strong-chat-internal-token-value-123")
	t.Setenv("IAM_RPC_TARGET", "iam:9002")
	t.Setenv("INTERNAL_SERVICE_TOKENS", `{"runtime":"runtime-test-workload-token-0123456789"}`)
	t.Setenv("KNOWLEDGE_MCP_GRANT_KEY", "")
	if _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "KNOWLEDGE_MCP_GRANT_KEY") {
		t.Fatal("missing grant key accepted")
	}
	t.Setenv("KNOWLEDGE_MCP_GRANT_KEY", "separate-knowledge-grant-test-value")
	config, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if config.Environment != "single-vps" {
		t.Fatalf("environment = %q", config.Environment)
	}
}

func TestMemoryListenerRequiresSeparatePort(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("PORT", "8009")
	for _, port := range []string{"8009", "0", "65536", "invalid"} {
		t.Setenv("RPC_PORT", port)
		if _, err := LoadConfig(); err == nil || !(strings.Contains(err.Error(), "RPC_PORT") || strings.Contains(err.Error(), "RPCPort")) {
			t.Fatalf("port %s should be rejected, got %v", port, err)
		}
	}
	t.Setenv("RPC_PORT", "9010")
	if config, err := LoadConfig(); err != nil || config.RPCPort != 9010 {
		t.Fatalf("valid port: %d %v", config.RPCPort, err)
	}
}
