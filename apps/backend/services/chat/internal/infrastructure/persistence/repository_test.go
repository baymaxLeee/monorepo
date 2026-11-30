package persistence

import (
	"testing"

	"github.com/example/monorepo/chat/internal/application"
)

func TestConversationIntentMatchesCurrentOrLegacyFingerprint(t *testing.T) {
	intent := application.ConversationIntent{
		Operation:               application.ConversationCreate,
		CreateFingerprint:       "current",
		LegacyCreateFingerprint: "legacy",
	}
	for _, fingerprint := range []string{"current", "legacy"} {
		existing := application.Conversation{Operation: application.ConversationCreate, CreateFingerprint: fingerprint}
		if !conversationIntentMatches(existing, intent) {
			t.Fatalf("fingerprint %q did not match", fingerprint)
		}
	}
	for _, existing := range []application.Conversation{
		{Operation: application.ConversationCreate, CreateFingerprint: "other"},
		{Operation: application.ConversationFork, CreateFingerprint: "current"},
	} {
		if conversationIntentMatches(existing, intent) {
			t.Fatalf("unexpected intent match: %#v", existing)
		}
	}
}
