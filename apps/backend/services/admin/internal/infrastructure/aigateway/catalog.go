package aigateway

import (
	"context"

	"github.com/example/monorepo/admin/internal/application"
	aigatewayv1 "github.com/example/monorepo/inner-api-go/gen/ai_gateway/v1"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
)

type Catalog struct {
	client aigatewayv1.CapabilityServiceClient
}

func New(client aigatewayv1.CapabilityServiceClient) Catalog { return Catalog{client: client} }

func (catalog Catalog) List(ctx context.Context, workspaceID, tenantID string) ([]application.ModelProviderCatalogItem, error) {
	response, err := catalog.client.ListProviderCatalog(ctx, &aigatewayv1.ListProviderCatalogRequest{Actor: &commonv1.ActorContext{WorkspaceId: workspaceID, TenantId: tenantID}})
	if err != nil {
		return nil, err
	}
	items := make([]application.ModelProviderCatalogItem, 0, len(response.GetProviders()))
	for _, provider := range response.GetProviders() {
		var maxOutputTokens *int
		if provider.MaxOutputTokens != nil {
			value := int(provider.GetMaxOutputTokens())
			maxOutputTokens = &value
		}
		items = append(items, application.ModelProviderCatalogItem{ID: provider.GetId(), Kind: kindName(provider.GetProviderKind()), MaxOutputTokens: maxOutputTokens, IsEnabled: provider.GetIsEnabled()})
	}
	return items, nil
}

func kindName(kind aigatewayv1.ProviderKind) string {
	switch kind {
	case aigatewayv1.ProviderKind_PROVIDER_KIND_CHAT:
		return "chat"
	case aigatewayv1.ProviderKind_PROVIDER_KIND_IMAGE:
		return "image"
	case aigatewayv1.ProviderKind_PROVIDER_KIND_VIDEO:
		return "video"
	case aigatewayv1.ProviderKind_PROVIDER_KIND_EMBEDDING:
		return "embedding"
	case aigatewayv1.ProviderKind_PROVIDER_KIND_RERANK:
		return "rerank"
	default:
		return ""
	}
}
