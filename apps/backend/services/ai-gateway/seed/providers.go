package seed

import "github.com/example/monorepo/ai-gateway/internal/application"

const arkAPIRoot = "https://ark.cn-beijing.volces.com/api/v3"

// Providers is the reviewed, non-secret model baseline for the bootstrapped
// workspace. The shared Ark credential is injected by the deployment and is
// encrypted by AI Gateway before any row is persisted.
func Providers(apiKey string) []application.SeedProvider {
	dialect := "ark_responses"
	contextWindow, maxOutputTokens := 500*1024, 128*1024
	chat := func(id, model string, isDefault bool) application.SeedProvider {
		return application.SeedProvider{ID: id, CreateProvider: application.CreateProvider{
			Model: model, Kind: "chat", ResponsesDialect: &dialect, BaseURL: arkAPIRoot, APIKey: apiKey,
			ContextWindow: &contextWindow, MaxOutputTokens: &maxOutputTokens,
			SupportsImageInput: true, IsDefault: isDefault, IsEnabled: true,
		}}
	}
	media := func(id, model, kind, unit string) application.SeedProvider {
		return application.SeedProvider{ID: id, CreateProvider: application.CreateProvider{
			Model: model, Kind: kind, BaseURL: arkAPIRoot, APIKey: apiKey,
			Pricing:   map[string]any{"currency": "CNY", "unit": unit, "unit_price_micros": float64(1)},
			IsEnabled: true,
		}}
	}
	return []application.SeedProvider{
		chat("ark-chat-deepseek-v4-flash", "deepseek-v4-1-flash-261017", true),
		chat("ark-chat-doubao-evolving", "doubao-seed-evolving", false),
		chat("ark-chat-kimi-k3-pro", "kimi-k3-1-pro-261024", false),
		chat("ark-chat-glm-5-4", "glm-5-4-261123", false),
		media("ark-image-seedream-5-5", "doubao-seedream-5-5-261028", "image", "generated_item"),
		media("ark-video-seedance-2-5", "doubao-seedance-2-5-260628", "video", "generated_second"),
		{ID: "ark-embed-vision-251215", CreateProvider: application.CreateProvider{
			Model: "doubao-embedding-vision-251215", Kind: "embedding", BaseURL: arkAPIRoot,
			APIKey: apiKey, IsEnabled: true,
		}},
	}
}
