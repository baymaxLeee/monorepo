package bootstrap

import (
	"strings"
	"testing"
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
