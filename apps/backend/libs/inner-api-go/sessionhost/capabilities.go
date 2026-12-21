package sessionhost

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	adminv1 "github.com/example/monorepo/inner-api-go/gen/admin/v1"
	aigatewayv1 "github.com/example/monorepo/inner-api-go/gen/ai_gateway/v1"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
	iamv1 "github.com/example/monorepo/inner-api-go/gen/iam/v1"
	"github.com/example/monorepo/inner-api-go/resourcegrant"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

type CapabilityResolver struct {
	membership   iamv1.MembershipServiceClient
	product      string
	providers    aigatewayv1.CapabilityServiceClient
	settings     adminv1.ConfigurationServiceClient
	resourceKeys map[string]string
}

func NewCapabilityResolver(product string, adminConnection, aiGatewayConnection, iamConnection grpc.ClientConnInterface, resourceKeys map[string]string) *CapabilityResolver {
	return &CapabilityResolver{product: product,
		membership:   iamv1.NewMembershipServiceClient(iamConnection),
		providers:    aigatewayv1.NewCapabilityServiceClient(aiGatewayConnection),
		settings:     adminv1.NewConfigurationServiceClient(adminConnection),
		resourceKeys: resourceKeys,
	}
}

func (resolver *CapabilityResolver) ResolveWorkspaceRole(ctx context.Context, scope AuthContext) (string, error) {
	result, err := resolver.membership.ResolveWorkspaceRole(ctx, &iamv1.ResolveWorkspaceRoleRequest{Actor: actor(scope)})
	if err != nil {
		return "", capabilityRPCError("resolve workspace role", err)
	}
	if result.GetWorkspaceRole() == "" {
		return "", errors.New("IAM returned an empty workspace role")
	}
	return result.GetWorkspaceRole(), nil
}

func (resolver *CapabilityResolver) ResolveTurn(
	ctx context.Context,
	scope AuthContext,
	providerID *string,
	bindings ResourceBindings,
) (TurnCapabilities, error) {
	provider, err := resolver.ResolveProvider(ctx, scope, providerID)
	if err != nil {
		return TurnCapabilities{}, err
	}
	grants, err := resolver.IssueResources(scope, bindings)
	if err != nil {
		return TurnCapabilities{}, err
	}
	skills, err := resolver.resolveSkills(ctx, scope)
	if err != nil {
		return TurnCapabilities{}, err
	}
	return TurnCapabilities{
		Provider: provider, ToolGrant: provider.ToolGrant, ResourceGrants: grants, Skills: skills,
	}, nil
}

func actor(scope AuthContext) *commonv1.ActorContext {
	return &commonv1.ActorContext{UserId: scope.UserID, TenantId: scope.TenantID, WorkspaceId: scope.WorkspaceID}
}

func (resolver *CapabilityResolver) ResolveProvider(
	ctx context.Context,
	scope AuthContext,
	providerID *string,
) (RuntimeProviderCapability, error) {
	request := &aigatewayv1.IssueProviderCapabilityRequest{Actor: actor(scope), ProductKey: resolver.product}
	audience := "runtime"
	request.Audience = &audience
	if providerID != nil && *providerID != "" {
		request.ProviderId = providerID
	} else {
		kind := aigatewayv1.ProviderKind_PROVIDER_KIND_CHAT
		request.Kind = &kind
	}
	response, err := resolver.providers.IssueProviderCapability(ctx, request)
	if err != nil {
		return RuntimeProviderCapability{}, capabilityRPCError("resolve Runtime provider", err)
	}
	provider := response.GetProvider()
	if provider == nil {
		return RuntimeProviderCapability{}, errors.New("AI Gateway returned no Runtime provider")
	}
	if provider.GetProviderKind() != aigatewayv1.ProviderKind_PROVIDER_KIND_CHAT || !provider.GetIsEnabled() {
		return RuntimeProviderCapability{}, errors.New("selected Runtime provider is not an enabled chat provider")
	}
	return RuntimeProviderCapability{
		ID: provider.GetId(), Model: provider.GetModel(), BaseURL: provider.GetGatewayBaseUrl(),
		ToolGrant: response.GetToolGrant(), AccessToken: provider.GetAccessToken(), ContextWindow: int(provider.GetContextWindow()),
		MaxOutputTokens: int(provider.GetMaxOutputTokens()), SupportsImageInput: provider.GetSupportsImageInput(),
		ProviderKind: "chat",
	}, nil
}

func (resolver *CapabilityResolver) resolveSkills(ctx context.Context, scope AuthContext) ([]map[string]any, error) {
	listed, err := resolver.settings.ListSkills(ctx, &adminv1.ListSkillsRequest{Actor: actor(scope)})
	if err != nil {
		return nil, capabilityRPCError("list Runtime skills", err)
	}
	result := make([]map[string]any, 0, len(listed.GetSkills()))
	for _, summary := range listed.GetSkills() {
		response, err := resolver.settings.GetSkill(ctx, &adminv1.GetSkillRequest{Actor: actor(scope), SkillId: summary.GetId()})
		if err != nil {
			return nil, capabilityRPCError("resolve Runtime skill", err)
		}
		skill := response.GetSkill()
		if skill == nil {
			return nil, fmt.Errorf("admin returned no Runtime skill %s", summary.GetId())
		}
		files := make(map[string]any, len(skill.GetFiles()))
		for _, path := range skill.GetFiles() {
			fileResponse, err := resolver.settings.GetSkillFile(ctx, &adminv1.GetSkillFileRequest{
				Actor: actor(scope), SkillId: skill.GetId(), Path: path,
			})
			if err != nil {
				return nil, capabilityRPCError("resolve Runtime skill file", err)
			}
			file := fileResponse.GetFile()
			if file == nil {
				return nil, fmt.Errorf("admin returned no Runtime skill %s file %s", skill.GetId(), path)
			}
			resource, err := skillFileCapability(file)
			if err != nil {
				return nil, fmt.Errorf("resolve Runtime skill %s file %s: %w", skill.GetId(), path, err)
			}
			files[path] = resource
		}
		result = append(result, map[string]any{
			"id": skill.GetId(), "name": skill.GetName(), "description": skill.GetDescription(),
			"body": skill.GetBody(), "files": files,
		})
	}
	return result, nil
}

func skillFileCapability(file *adminv1.SkillFile) (map[string]any, error) {
	mimeType := any(nil)
	if file.MimeType != nil {
		mimeType = file.GetMimeType()
	}
	switch file.GetStorageKind() {
	case "inline":
		if file.Content == nil {
			return nil, errors.New("inline skill file has no content")
		}
		return map[string]any{"storageKind": "inline", "mimeType": mimeType, "content": file.GetContent()}, nil
	case "asset":
		if file.AssetId == nil || file.RevisionId == nil || file.SizeBytes == nil || file.Sha256 == nil || file.Url == nil {
			return nil, errors.New("asset skill file has incomplete immutable revision metadata")
		}
		return map[string]any{
			"storageKind": "asset", "mimeType": mimeType, "assetId": file.GetAssetId(),
			"revisionId": file.GetRevisionId(), "sizeBytes": file.GetSizeBytes(), "sha256": file.GetSha256(),
			"url": file.GetUrl(),
		}, nil
	default:
		return nil, fmt.Errorf("unsupported skill file storage kind %q", file.GetStorageKind())
	}
}

// IssueResources attests the verified product scope. The execution host alone
// decides which packages, tools and endpoints may consume these grants.
func (resolver *CapabilityResolver) IssueResources(scope AuthContext, bindings ResourceBindings) (ResourceGrants, error) {
	for _, value := range []string{scope.UserID, scope.TenantID, scope.WorkspaceID, scope.WorkspaceRole} {
		if strings.TrimSpace(value) == "" {
			return nil, &Error{Status: 403, Code: "capability_forbidden", Message: "missing product scope"}
		}
	}
	for audience := range bindings {
		if resolver.resourceKeys[audience] == "" {
			return nil, errors.New("unexpected resource binding")
		}
	}
	now := time.Now()
	grants := make(ResourceGrants, len(resolver.resourceKeys))
	for audience, key := range resolver.resourceKeys {
		claims := map[string]string{"user": scope.UserID, "tenant": scope.TenantID, "workspace": scope.WorkspaceID, "role": scope.WorkspaceRole}
		for name, value := range bindings[audience] {
			if _, reserved := claims[name]; reserved || strings.TrimSpace(value) == "" {
				return nil, errors.New("invalid product resource binding")
			}
			claims[name] = value
		}
		token, err := resourcegrant.Seal(audience, key, claims, now)
		if err != nil {
			return nil, err
		}
		grants[audience] = ResourceGrant{Token: token, ExpiresAt: now.Add(resourcegrant.Lifetime), Bindings: bindings[audience]}
	}
	return grants, nil
}

func capabilityRPCError(operation string, err error) error {
	if innerruntime.IsWorkloadIdentityError(err) {
		return &Error{
			Status:  502,
			Code:    "internal_auth_failed",
			Message: "internal capability service authentication failed",
		}
	}
	switch status.Code(err) {
	case codes.Unauthenticated:
		return &Error{
			Status:  401,
			Code:    "capability_unauthorized",
			Message: "capability request is not authenticated",
		}
	case codes.PermissionDenied:
		return &Error{
			Status:  403,
			Code:    "capability_forbidden",
			Message: "capability request is not allowed",
		}
	case codes.Aborted:
		return &Error{
			Status:  409,
			Code:    "capability_configuration_changed",
			Message: "capability configuration changed; retry the request",
		}
	case codes.Unavailable, codes.DeadlineExceeded:
		return &Error{
			Status:  503,
			Code:    "capability_service_unavailable",
			Message: "internal capability service is unavailable",
		}
	default:
		return fmt.Errorf("%s: %w", operation, err)
	}
}
