package seed

import "testing"

func TestProvidersAreOneScopedArkBaseline(t *testing.T) {
	t.Parallel()
	providers := Providers("test-only-key")
	if len(providers) != 7 {
		t.Fatalf("provider count = %d, want 7", len(providers))
	}
	seen := map[string]bool{}
	defaults := 0
	for _, provider := range providers {
		if provider.ID == "" || seen[provider.ID] {
			t.Fatalf("duplicate or empty provider ID %q", provider.ID)
		}
		seen[provider.ID] = true
		value := provider.CreateProvider
		if value.BaseURL != arkAPIRoot || value.APIKey != "test-only-key" || !value.IsEnabled {
			t.Fatalf("invalid shared Ark configuration for %s", provider.ID)
		}
		if value.Kind == "chat" {
			if value.ContextWindow == nil || *value.ContextWindow != 500*1024 || value.MaxOutputTokens == nil || *value.MaxOutputTokens != 128*1024 {
				t.Fatalf("invalid chat token budget for %s", provider.ID)
			}
			if value.ResponsesDialect == nil || *value.ResponsesDialect != "ark_responses" || !value.SupportsImageInput {
				t.Fatalf("invalid chat capabilities for %s", provider.ID)
			}
			if value.IsDefault {
				defaults++
			}
		} else if value.ContextWindow != nil || value.MaxOutputTokens != nil || value.ResponsesDialect != nil {
			t.Fatalf("non-chat provider %s carries inference-only fields", provider.ID)
		}
	}
	if defaults != 1 {
		t.Fatalf("default chat provider count = %d, want 1", defaults)
	}
}
