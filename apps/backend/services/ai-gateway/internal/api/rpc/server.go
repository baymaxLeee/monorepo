package rpcapi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/example/monorepo/ai-gateway/internal/application"
	aigatewayv1 "github.com/example/monorepo/inner-api-go/gen/ai_gateway/v1"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

type Server struct {
	aigatewayv1.UnimplementedCapabilityServiceServer
	Providers  application.ProviderService
	GatewayURL string
}

func Register(server *grpc.Server, providers application.ProviderService, gatewayURL string) {
	aigatewayv1.RegisterCapabilityServiceServer(server, &Server{Providers: providers, GatewayURL: gatewayURL})
}

func Authorizer() innerruntime.Authorizer {
	return innerruntime.AuthorizeFunc(func(caller, method string) bool {
		if caller == "tools" {
			return method == aigatewayv1.CapabilityService_ResolveToolGrant_FullMethodName || method == aigatewayv1.CapabilityService_ListProviderCatalog_FullMethodName || method == aigatewayv1.CapabilityService_IssueProviderCapability_FullMethodName
		}
		if caller == "admin" {
			return method == aigatewayv1.CapabilityService_ListProviderCatalog_FullMethodName
		}
		if caller != "chat" && caller != "canvas" && caller != "knowledge" {
			return false
		}
		switch method {
		case aigatewayv1.CapabilityService_IssueProviderCapability_FullMethodName,
			aigatewayv1.CapabilityService_ListProviderCapabilities_FullMethodName,
			aigatewayv1.CapabilityService_ListProviderCatalog_FullMethodName:
			return true
		default:
			return false
		}
	})
}

func (s *Server) IssueProviderCapability(ctx context.Context, request *aigatewayv1.IssueProviderCapabilityRequest) (*aigatewayv1.IssueProviderCapabilityResponse, error) {
	actor, err := actor(request.GetActor())
	if err != nil {
		return nil, err
	}
	caller := innerruntime.CallerFromContext(ctx)
	audience := caller
	if request.Audience != nil {
		audience = strings.TrimSpace(request.GetAudience())
	}
	delegated := audience == "runtime" && (caller == "chat" || caller == "canvas" && request.GetProductKey() == "canvas")
	if audience != caller && !delegated {
		return nil, status.Error(codes.PermissionDenied, "capability audience is not allowed for caller")
	}
	providerID := ""
	if request.ProviderId != nil {
		providerID = request.GetProviderId()
	}
	kind := ""
	if request.Kind != nil {
		kind = providerKindName(request.GetKind())
		if kind == "" {
			return nil, status.Error(codes.InvalidArgument, "provider kind is invalid")
		}
	}
	if delegated && caller == "canvas" {
		if kind != "" && kind != "chat" {
			return nil, status.Error(codes.PermissionDenied, "chat provider required")
		}
		kind = "chat"
	}
	if caller == "tools" && (providerID == "" || (kind != "image" && kind != "video") || request.GetProductKey() != "tools") {
		return nil, status.Error(codes.PermissionDenied, "media provider required")
	}
	value, err := s.Providers.IssueCapability(ctx, actor, application.IssueCapabilityInput{
		ProviderID: providerID, Kind: kind, Audience: audience, ProductKey: request.GetProductKey(),
		GatewayURL: s.GatewayURL, MediaTaskManagement: request.GetMediaTaskManagement(),
	}, time.Now().UTC())
	if err != nil {
		return nil, rpcError(err)
	}
	response := &aigatewayv1.IssueProviderCapabilityResponse{Provider: capability(value)}
	if delegated && value.Provider.Kind == "chat" {
		response.ToolGrant, err = s.Providers.IssueToolGrant(actor, time.Now().UTC())
		if err != nil {
			return nil, rpcError(err)
		}
	}
	return response, nil
}

func (s *Server) ListProviderCapabilities(ctx context.Context, request *aigatewayv1.ListProviderCapabilitiesRequest) (*aigatewayv1.ListProviderCapabilitiesResponse, error) {
	actor, err := actor(request.GetActor())
	if err != nil {
		return nil, err
	}
	caller := innerruntime.CallerFromContext(ctx)
	audience := caller
	if request.Audience != nil {
		audience = strings.TrimSpace(request.GetAudience())
	}
	if audience != caller && !(caller == "chat" && audience == "runtime") {
		return nil, status.Error(codes.PermissionDenied, "capability audience is not allowed for caller")
	}
	allowedKinds := map[string]bool{}
	for _, kind := range request.GetKinds() {
		name := providerKindName(kind)
		if name == "" {
			return nil, status.Error(codes.InvalidArgument, "provider kind is invalid")
		}
		allowedKinds[name] = true
	}
	providers, err := s.Providers.Catalog(ctx, actor.WorkspaceID, actor.TenantID)
	if err != nil {
		return nil, rpcError(err)
	}
	result := make([]*aigatewayv1.ProviderCapability, 0, len(providers))
	for _, provider := range providers {
		if !provider.IsEnabled || len(allowedKinds) > 0 && !allowedKinds[provider.Kind] {
			continue
		}
		value, issueErr := s.Providers.IssueCapability(ctx, actor, application.IssueCapabilityInput{
			ProviderID: provider.ID, Audience: audience, ProductKey: request.GetProductKey(), GatewayURL: s.GatewayURL,
		}, time.Now().UTC())
		if issueErr != nil {
			return nil, rpcError(issueErr)
		}
		result = append(result, capability(value))
	}
	return &aigatewayv1.ListProviderCapabilitiesResponse{Providers: result}, nil
}

func (s *Server) ListProviderCatalog(ctx context.Context, request *aigatewayv1.ListProviderCatalogRequest) (*aigatewayv1.ListProviderCatalogResponse, error) {
	actor, err := scopedActor(request.GetActor())
	if err != nil {
		return nil, err
	}
	providers, err := s.Providers.Catalog(ctx, actor.WorkspaceID, actor.TenantID)
	if err != nil {
		return nil, rpcError(err)
	}
	result := make([]*aigatewayv1.ProviderCatalogItem, 0, len(providers))
	for _, provider := range providers {
		item := &aigatewayv1.ProviderCatalogItem{Id: provider.ID, Model: provider.Model, ProviderKind: providerKind(provider.Kind), Pricing: pricing(provider.PricingJSON), IsDefault: provider.IsDefault, IsEnabled: provider.IsEnabled}
		if provider.MaxOutputTokens != nil {
			value := int32(*provider.MaxOutputTokens)
			item.MaxOutputTokens = &value
		}
		result = append(result, item)
	}
	return &aigatewayv1.ListProviderCatalogResponse{Providers: result}, nil
}

func scopedActor(value *commonv1.ActorContext) (application.Actor, error) {
	if value == nil || strings.TrimSpace(value.GetWorkspaceId()) == "" || strings.TrimSpace(value.GetTenantId()) == "" {
		return application.Actor{}, status.Error(codes.InvalidArgument, "actor workspace_id and tenant_id are required")
	}
	return application.Actor{UserID: value.GetUserId(), WorkspaceID: value.GetWorkspaceId(), TenantID: value.GetTenantId()}, nil
}

func actor(value *commonv1.ActorContext) (application.Actor, error) {
	if value == nil || strings.TrimSpace(value.GetUserId()) == "" || strings.TrimSpace(value.GetWorkspaceId()) == "" || strings.TrimSpace(value.GetTenantId()) == "" {
		return application.Actor{}, status.Error(codes.InvalidArgument, "actor user_id, workspace_id and tenant_id are required")
	}
	return application.Actor{UserID: value.GetUserId(), WorkspaceID: value.GetWorkspaceId(), TenantID: value.GetTenantId()}, nil
}

func capability(value application.ProviderCapability) *aigatewayv1.ProviderCapability {
	provider := value.Provider
	return &aigatewayv1.ProviderCapability{Id: provider.ID, Model: provider.Model, ProviderKind: providerKind(provider.Kind), GatewayBaseUrl: value.GatewayURL, AccessToken: value.AccessToken, Pricing: pricing(provider.PricingJSON), ContextWindow: tokenValue(provider.ContextWindow), MaxOutputTokens: tokenValue(provider.MaxOutputTokens), SupportsImageInput: provider.SupportsImageInput, IsDefault: provider.IsDefault, IsEnabled: provider.IsEnabled}
}

func tokenValue(value *int) int32 {
	if value == nil {
		return 0
	}
	return int32(*value)
}

func providerKind(value string) aigatewayv1.ProviderKind {
	switch value {
	case "chat":
		return aigatewayv1.ProviderKind_PROVIDER_KIND_CHAT
	case "image":
		return aigatewayv1.ProviderKind_PROVIDER_KIND_IMAGE
	case "video":
		return aigatewayv1.ProviderKind_PROVIDER_KIND_VIDEO
	case "embedding":
		return aigatewayv1.ProviderKind_PROVIDER_KIND_EMBEDDING
	case "rerank":
		return aigatewayv1.ProviderKind_PROVIDER_KIND_RERANK
	default:
		return aigatewayv1.ProviderKind_PROVIDER_KIND_UNSPECIFIED
	}
}

func providerKindName(value aigatewayv1.ProviderKind) string {
	switch value {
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

func pricing(raw *string) *aigatewayv1.ProviderPricing {
	if raw == nil {
		return nil
	}
	value := map[string]any{}
	if json.Unmarshal([]byte(*raw), &value) != nil {
		return nil
	}
	currency, _ := value["currency"].(string)
	unit, _ := value["unit"].(string)
	price, _ := value["unit_price_micros"].(float64)
	result := &aigatewayv1.ProviderPricing{Currency: currency, UnitPriceMicros: int64(price)}
	if unit == "generated_item" {
		result.Unit = aigatewayv1.PricingUnit_PRICING_UNIT_GENERATED_ITEM
	}
	if unit == "generated_second" {
		result.Unit = aigatewayv1.PricingUnit_PRICING_UNIT_GENERATED_SECOND
	}
	return result
}

func rpcError(err error) error {
	var appError *application.Error
	if !errors.As(err, &appError) {
		return status.Error(codes.Internal, "internal server error")
	}
	code := codes.Internal
	switch appError.Status {
	case 400:
		code = codes.InvalidArgument
	case 401:
		code = codes.Unauthenticated
	case 403:
		code = codes.PermissionDenied
	case 404:
		code = codes.NotFound
	case 409:
		code = codes.FailedPrecondition
	case 429:
		code = codes.ResourceExhausted
	}
	return status.Error(code, appError.Message)
}

func (s *Server) ResolveToolGrant(ctx context.Context, request *aigatewayv1.ResolveToolGrantRequest) (*aigatewayv1.ResolveToolGrantResponse, error) {
	if innerruntime.CallerFromContext(ctx) != "tools" {
		return nil, status.Error(codes.PermissionDenied, "tool service required")
	}
	a, err := s.Providers.ResolveToolGrant(request.GetGrant(), time.Now().UTC())
	if err != nil {
		return nil, rpcError(err)
	}
	return &aigatewayv1.ResolveToolGrantResponse{UserId: a.UserID, WorkspaceId: a.WorkspaceID, TenantId: a.TenantID}, nil
}
