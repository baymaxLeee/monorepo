package bootstrap

import (
	"strings"
	"testing"
	"time"
)

func TestLoadAcceptsOnlyCurrentAdminCallers(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("INTERNAL_SERVICE_TOKENS", `{"canvas":"canvas-token","chat":"chat-token"}`)
	config, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if len(config.InternalServiceTokens) != 2 {
		t.Fatalf("InternalServiceTokens = %#v", config.InternalServiceTokens)
	}
}

func TestLoadRejectsRetiredKnowledgeCaller(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("INTERNAL_SERVICE_TOKENS", `{"canvas":"canvas-token","chat":"chat-token","knowledge":"knowledge-token"}`)
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "exactly canvas and chat") {
		t.Fatalf("Load() error = %v, want retired caller rejection", err)
	}
}

func TestLoadRejectsUnboundedRPCTimeout(t *testing.T) {
	t.Setenv("ENVIRONMENT", "development")
	t.Setenv("SHUTDOWN_TIMEOUT", "2s")
	t.Setenv("RPC_TIMEOUT", "48s")
	cfg, err := Load()
	if err != nil || cfg.RPCTimeout != 48*time.Second || cfg.ShutdownTimeout != 2*time.Second {
		t.Fatalf("deadlines do not match settings: %v", err)
	}
	t.Setenv("RPC_TIMEOUT", "0s")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "RPC_TIMEOUT") {
		t.Fatal("must reject invalid RPC_TIMEOUT", err)
	}
}
