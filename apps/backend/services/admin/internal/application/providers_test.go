package application

import "testing"

func TestValidateProviderRequiresArkForChat(t *testing.T) {
	t.Parallel()

	ark := "ark_responses"
	contextWindow, maxOutput := 128_000, 8_192
	if err := validateProvider("chat", &ark, nil, &contextWindow, &maxOutput, false, true); err != nil {
		t.Fatalf("Ark chat provider rejected: %v", err)
	}

	for _, dialect := range []string{"openai_responses", "deepseek_responses"} {
		dialect := dialect
		t.Run(dialect, func(t *testing.T) {
			t.Parallel()
			if err := validateProvider("chat", &dialect, nil, &contextWindow, &maxOutput, false, true); err == nil {
				t.Fatalf("legacy dialect %q was accepted", dialect)
			}
		})
	}
}

func TestValidateProviderScopesTokenBudgetsToChat(t *testing.T) {
	t.Parallel()
	contextWindow, maxOutput := 300*1024, 128*1024
	if err := validateProvider("embedding", nil, nil, nil, nil, false, true); err != nil {
		t.Fatalf("embedding without token budget rejected: %v", err)
	}
	if err := validateProvider("embedding", nil, nil, &contextWindow, &maxOutput, false, true); err == nil {
		t.Fatal("embedding accepted inference-only token budget")
	}
	ark := "ark_responses"
	if err := validateProvider("chat", &ark, nil, nil, nil, false, true); err == nil {
		t.Fatal("chat accepted missing token budget")
	}
}

func TestValidateProviderRejectsUnknownKind(t *testing.T) {
	t.Parallel()
	if err := validateProvider("audio", nil, nil, nil, nil, false, true); err == nil {
		t.Fatal("unknown provider kind was accepted")
	}
}
