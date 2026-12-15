package application

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/example/monorepo/ai-gateway/internal/providerurl"
	"github.com/google/uuid"
)

type ProviderCapability struct {
	Provider                domain.Provider
	GatewayURL, AccessToken string
}

type IssueCapabilityInput struct {
	ProviderID, Kind, Audience, ProductKey, GatewayURL string
	MediaTaskManagement                                bool
}

func (s ProviderService) IssueCapability(ctx context.Context, actor Actor, input IssueCapabilityInput, now time.Time) (ProviderCapability, error) {
	if strings.TrimSpace(actor.UserID) == "" || strings.TrimSpace(actor.WorkspaceID) == "" || strings.TrimSpace(actor.TenantID) == "" {
		return ProviderCapability{}, BadRequest("provider capability requires actor user_id, workspace_id and tenant_id")
	}
	if strings.TrimSpace(input.ProductKey) == "" || strings.TrimSpace(input.Audience) == "" {
		return ProviderCapability{}, BadRequest("provider capability requires product_key and audience")
	}
	var provider domain.Provider
	var err error
	if input.ProviderID != "" {
		provider, err = s.Repository.Get(ctx, input.ProviderID, actor.WorkspaceID, actor.TenantID)
	} else if input.Kind != "" {
		provider, err = s.Repository.ByKind(ctx, actor.WorkspaceID, actor.TenantID, input.Kind)
	} else {
		provider, err = s.Repository.Default(ctx, actor.WorkspaceID, actor.TenantID)
	}
	if s.Errors.IsNotFound(err) {
		return ProviderCapability{}, NotFound("model provider not found")
	}
	if err != nil {
		return ProviderCapability{}, err
	}
	if input.Kind != "" && input.Kind != provider.Kind {
		return ProviderCapability{}, Forbidden("unexpected provider kind")
	}
	if !provider.IsEnabled && !input.MediaTaskManagement {
		return ProviderCapability{}, Conflict("model provider is disabled")
	}
	if input.MediaTaskManagement && (input.ProviderID == "" || provider.Kind != "video") {
		return ProviderCapability{}, BadRequest("media task management requires an explicit video provider")
	}
	claims := domain.InvocationGrant{
		Binding: modelBinding(provider), Version: "v1", ProviderID: provider.ID, UserID: actor.UserID, TenantID: actor.TenantID,
		WorkspaceID: actor.WorkspaceID, ProductKey: input.ProductKey, Audience: input.Audience,
		MediaTaskManagement: input.MediaTaskManagement, ExpiresAtUnix: now.Add(time.Hour).Unix(),
	}
	raw, _ := json.Marshal(claims)
	token, err := s.Keys.Encrypt(string(raw))
	if err != nil {
		return ProviderCapability{}, err
	}
	return ProviderCapability{Provider: provider, GatewayURL: strings.TrimRight(input.GatewayURL, "/") + "/v1", AccessToken: token}, nil
}

func (s ProviderService) ResolveGrant(ctx context.Context, token string, now time.Time) (domain.InvocationGrant, domain.Provider, error) {
	raw, err := s.Keys.Decrypt(token)
	if err != nil {
		return domain.InvocationGrant{}, domain.Provider{}, Forbidden("invalid AI Gateway invocation grant")
	}
	var grant domain.InvocationGrant
	if json.Unmarshal([]byte(raw), &grant) != nil || grant.Version != "v1" || grant.ProviderID == "" || grant.UserID == "" || grant.ExpiresAtUnix <= now.Unix() {
		return domain.InvocationGrant{}, domain.Provider{}, Forbidden("expired or invalid AI Gateway invocation grant")
	}
	provider, err := s.Repository.Get(ctx, grant.ProviderID, grant.WorkspaceID, grant.TenantID)
	if err != nil {
		return domain.InvocationGrant{}, domain.Provider{}, err
	}
	if !provider.IsEnabled && !grant.MediaTaskManagement {
		return domain.InvocationGrant{}, domain.Provider{}, Conflict("model provider is disabled")
	}
	if provider.Kind == "chat" && grant.Binding != modelBinding(provider) {
		return domain.InvocationGrant{}, domain.Provider{}, Conflict("model configuration changed")
	}
	return grant, provider, nil
}

type ProviderService struct {
	Repository ProviderRepository
	Keys       SecretCipher
	Errors     ErrorClassifier
	Probe      ProviderProbe
}

type TestProviderInput struct {
	BaseURL *string
	APIKey  *string
	Model   *string
}
type ProviderPublic struct {
	Provider     domain.Provider
	APIKeyMasked string
	Pricing      map[string]any
}
type ProviderInternal struct {
	Provider domain.Provider
	APIKey   string
	Pricing  map[string]any
}
type CreateProvider struct {
	Model, Kind, BaseURL, APIKey             string
	ResponsesDialect                         *string
	Pricing                                  map[string]any
	ContextWindow, MaxOutputTokens           *int
	SupportsImageInput, IsDefault, IsEnabled bool
}

type SeedProvider struct {
	ID string
	CreateProvider
}

func parseObject(raw string) map[string]any {
	value := map[string]any{}
	_ = json.Unmarshal([]byte(raw), &value)
	return value
}
func parseOptionalObject(raw *string) map[string]any {
	if raw == nil {
		return nil
	}
	return parseObject(*raw)
}
func (s ProviderService) public(p domain.Provider) (ProviderPublic, error) {
	key, err := s.Keys.Decrypt(p.APIKeyEncrypted)
	if err != nil {
		return ProviderPublic{}, NewError(500, "provider_key_undecryptable", err.Error())
	}
	return ProviderPublic{Provider: p, APIKeyMasked: maskSecret(key), Pricing: parseOptionalObject(p.PricingJSON)}, nil
}
func (s ProviderService) internal(p domain.Provider) (ProviderInternal, error) {
	key, err := s.Keys.Decrypt(p.APIKeyEncrypted)
	if err != nil {
		return ProviderInternal{}, NewError(500, "provider_key_undecryptable", err.Error())
	}
	return ProviderInternal{Provider: p, APIKey: key, Pricing: parseOptionalObject(p.PricingJSON)}, nil
}
func (s ProviderService) List(ctx context.Context, a Actor) ([]ProviderPublic, error) {
	rows, err := s.Repository.List(ctx, a.WorkspaceID, a.TenantID)
	if err != nil {
		return nil, err
	}
	out := make([]ProviderPublic, 0, len(rows))
	for _, row := range rows {
		p, err := s.public(row)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}
func (s ProviderService) Catalog(ctx context.Context, workspaceID, tenantID string) ([]domain.Provider, error) {
	return s.Repository.List(ctx, workspaceID, tenantID)
}
func (s ProviderService) Get(ctx context.Context, id, workspaceID, tenantID string) (ProviderPublic, error) {
	p, err := s.Repository.Get(ctx, id, workspaceID, tenantID)
	if s.Errors.IsNotFound(err) {
		return ProviderPublic{}, NotFound("model provider %s not found", id)
	}
	if err != nil {
		return ProviderPublic{}, err
	}
	return s.public(p)
}
func (s ProviderService) GetInternal(ctx context.Context, id, workspaceID, tenantID string, allowDisabled bool) (ProviderInternal, error) {
	p, err := s.Repository.Get(ctx, id, workspaceID, tenantID)
	if s.Errors.IsNotFound(err) {
		return ProviderInternal{}, NotFound("model provider %s not found", id)
	}
	if err != nil {
		return ProviderInternal{}, err
	}
	if !p.IsEnabled && !allowDisabled {
		return ProviderInternal{}, Conflict(fmt.Sprintf("model provider %s is disabled", id))
	}
	return s.internal(p)
}
func (s ProviderService) Default(ctx context.Context, workspaceID, tenantID string) (ProviderInternal, error) {
	p, err := s.Repository.Default(ctx, workspaceID, tenantID)
	if s.Errors.IsNotFound(err) {
		return ProviderInternal{}, NotFound("no default model provider for workspace %s", workspaceID)
	}
	if err != nil {
		return ProviderInternal{}, err
	}
	return s.internal(p)
}
func (s ProviderService) ByKind(ctx context.Context, workspaceID, tenantID, kind string) (ProviderInternal, error) {
	p, err := s.Repository.ByKind(ctx, workspaceID, tenantID, kind)
	if s.Errors.IsNotFound(err) {
		return ProviderInternal{}, NotFound("no enabled %s provider for workspace %s", kind, workspaceID)
	}
	if err != nil {
		return ProviderInternal{}, err
	}
	return s.internal(p)
}
func (s ProviderService) Create(ctx context.Context, a Actor, input CreateProvider) (ProviderPublic, error) {
	if err := RequireSuperAdmin(a); err != nil {
		return ProviderPublic{}, err
	}
	if err := validateProvider(input.Kind, input.ResponsesDialect, input.Pricing, input.ContextWindow, input.MaxOutputTokens, input.IsDefault, input.IsEnabled); err != nil {
		return ProviderPublic{}, err
	}
	baseURL, err := validatePublicURL(ctx, input.BaseURL)
	if err != nil {
		return ProviderPublic{}, err
	}
	encrypted, err := s.Keys.Encrypt(input.APIKey)
	if err != nil {
		return ProviderPublic{}, err
	}
	p := domain.Provider{ID: strings.ReplaceAll(uuid.NewString(), "-", "")[:12], UserID: a.UserID, WorkspaceID: a.WorkspaceID, TenantID: a.TenantID, Model: input.Model, Kind: input.Kind, ResponsesDialect: input.ResponsesDialect, BaseURL: baseURL, APIKeyEncrypted: encrypted, PricingJSON: pricingJSON(input.Pricing), ContextWindow: input.ContextWindow, MaxOutputTokens: input.MaxOutputTokens, SupportsImageInput: input.SupportsImageInput, IsDefault: input.IsDefault, IsEnabled: input.IsEnabled, Source: "operator"}
	p, err = s.Repository.Create(ctx, p, input.IsDefault)
	if err != nil {
		return ProviderPublic{}, err
	}
	return s.public(p)
}

// ReconcileSystemSeeds makes the reviewed deployment baseline authoritative while
// leaving operator-created providers untouched. The repository applies the set
// atomically so consumers never observe a partially seeded capability catalog.
func (s ProviderService) ReconcileSystemSeeds(ctx context.Context, a Actor, inputs []SeedProvider) error {
	if strings.TrimSpace(a.UserID) == "" || strings.TrimSpace(a.WorkspaceID) == "" || strings.TrimSpace(a.TenantID) == "" {
		return BadRequest("provider seed actor requires user_id, workspace_id and tenant_id")
	}
	seen := make(map[string]bool, len(inputs))
	providers := make([]domain.Provider, 0, len(inputs))
	defaultCount := 0
	for _, seed := range inputs {
		if seed.ID == "" || len(seed.ID) > 32 || seen[seed.ID] {
			return BadRequest("provider seed IDs must be unique non-empty values of at most 32 characters")
		}
		seen[seed.ID] = true
		input := seed.CreateProvider
		if err := validateProvider(input.Kind, input.ResponsesDialect, input.Pricing, input.ContextWindow, input.MaxOutputTokens, input.IsDefault, input.IsEnabled); err != nil {
			return fmt.Errorf("seed provider %s: %w", seed.ID, err)
		}
		baseURL, err := validatePublicURL(ctx, input.BaseURL)
		if err != nil {
			return fmt.Errorf("seed provider %s: %w", seed.ID, err)
		}
		if strings.TrimSpace(input.APIKey) == "" {
			return BadRequest("provider seed API key is required")
		}
		encrypted, err := s.Keys.Encrypt(input.APIKey)
		if err != nil {
			return err
		}
		if input.IsDefault {
			defaultCount++
		}
		providers = append(providers, domain.Provider{
			ID: seed.ID, UserID: a.UserID, WorkspaceID: a.WorkspaceID, TenantID: a.TenantID,
			Model: input.Model, Kind: input.Kind, ResponsesDialect: input.ResponsesDialect,
			BaseURL: baseURL, APIKeyEncrypted: encrypted, PricingJSON: pricingJSON(input.Pricing),
			ContextWindow: input.ContextWindow, MaxOutputTokens: input.MaxOutputTokens,
			SupportsImageInput: input.SupportsImageInput, IsDefault: input.IsDefault,
			IsEnabled: input.IsEnabled, Source: "system_seed",
		})
	}
	if defaultCount != 1 {
		return BadRequest("provider seed must contain exactly one default chat provider")
	}
	return s.Repository.ReconcileSystemSeeds(ctx, providers)
}

func pricingJSON(value map[string]any) *string {
	if value == nil {
		return nil
	}
	raw, _ := json.Marshal(value)
	text := string(raw)
	return &text
}
func (s ProviderService) Delete(ctx context.Context, a Actor, id string) error {
	if err := RequireSuperAdmin(a); err != nil {
		return err
	}
	deleted, err := s.Repository.Delete(ctx, id, a.WorkspaceID, a.TenantID)
	if err != nil {
		return err
	}
	if !deleted {
		return NotFound("model provider %s not found", id)
	}
	return nil
}
func (s ProviderService) Update(ctx context.Context, a Actor, value ProviderPublic, apiKey *string) (ProviderPublic, error) {
	if err := RequireSuperAdmin(a); err != nil {
		return ProviderPublic{}, err
	}
	p := value.Provider
	if err := validateProvider(p.Kind, p.ResponsesDialect, value.Pricing, p.ContextWindow, p.MaxOutputTokens, p.IsDefault, p.IsEnabled); err != nil {
		return ProviderPublic{}, err
	}
	if p.IsDefault && !p.IsEnabled {
		return ProviderPublic{}, Conflict("set a replacement default before disabling this provider")
	}
	baseURL, err := validatePublicURL(ctx, p.BaseURL)
	if err != nil {
		return ProviderPublic{}, err
	}
	p.BaseURL = baseURL
	if apiKey != nil {
		p.APIKeyEncrypted, err = s.Keys.Encrypt(*apiKey)
		if err != nil {
			return ProviderPublic{}, err
		}
	}
	p.PricingJSON = pricingJSON(value.Pricing)
	p, err = s.Repository.Save(ctx, p)
	if err != nil {
		return ProviderPublic{}, err
	}
	return s.public(p)
}
func (s ProviderService) BulkDelete(ctx context.Context, a Actor, ids []string) (int64, error) {
	if err := RequireSuperAdmin(a); err != nil {
		return 0, err
	}
	return s.Repository.BulkDelete(ctx, ids, a.WorkspaceID, a.TenantID)
}
func (s ProviderService) SetDefault(ctx context.Context, a Actor, id string) (ProviderPublic, error) {
	if err := RequireSuperAdmin(a); err != nil {
		return ProviderPublic{}, err
	}
	existing, err := s.Repository.Get(ctx, id, a.WorkspaceID, a.TenantID)
	if s.Errors.IsNotFound(err) {
		return ProviderPublic{}, NotFound("model provider %s not found", id)
	}
	if err != nil {
		return ProviderPublic{}, err
	}
	if existing.Kind != "chat" {
		return ProviderPublic{}, BadRequest("only chat providers can be set as default")
	}
	if !existing.IsEnabled {
		return ProviderPublic{}, Conflict("cannot mark a disabled provider as default")
	}
	p, err := s.Repository.SetDefault(ctx, id, a.WorkspaceID, a.TenantID)
	if err != nil {
		return ProviderPublic{}, err
	}
	return s.public(p)
}

func (s ProviderService) Test(ctx context.Context, a Actor, id string, input TestProviderInput) (ProviderProbeResult, error) {
	if err := RequireSuperAdmin(a); err != nil {
		return ProviderProbeResult{}, err
	}
	provider, err := s.GetInternal(ctx, id, a.WorkspaceID, a.TenantID, true)
	if err != nil {
		return ProviderProbeResult{}, err
	}
	baseURL, apiKey, model := provider.Provider.BaseURL, provider.APIKey, provider.Provider.Model
	if input.BaseURL != nil {
		baseURL, err = validatePublicURL(ctx, *input.BaseURL)
		if err != nil {
			return ProviderProbeResult{}, err
		}
	}
	if input.APIKey != nil {
		apiKey = *input.APIKey
	}
	if input.Model != nil {
		model = *input.Model
	}
	if strings.TrimSpace(apiKey) == "" || strings.TrimSpace(model) == "" {
		return ProviderProbeResult{}, BadRequest("provider test requires an API key and model")
	}
	if s.Probe == nil {
		return ProviderProbeResult{}, NewError(500, "provider_probe_unavailable", "provider probe is not configured")
	}
	return s.Probe.Probe(ctx, ProviderProbeRequest{
		Kind:    provider.Provider.Kind,
		BaseURL: baseURL, APIKey: apiKey, Model: model,
	}), nil
}

func maskSecret(value string) string {
	if len(value) <= 8 {
		return strings.Repeat("*", len(value))
	}
	return value[:4] + "****" + value[len(value)-4:]
}
func validateProvider(kind string, dialect *string, pricing map[string]any, contextWindow, maxOutput *int, isDefault, isEnabled bool) error {
	if kind != "chat" && kind != "image" && kind != "video" && kind != "embedding" {
		return BadRequest("provider_kind must be chat, image, video or embedding")
	}
	if kind == "chat" && (dialect == nil || *dialect != "ark_responses") {
		return BadRequest("chat providers must use ark_responses")
	}
	if kind != "chat" && dialect != nil {
		return BadRequest("responses_dialect is only valid for chat providers")
	}
	if kind == "chat" {
		if contextWindow == nil || maxOutput == nil || *contextWindow <= 0 || *maxOutput <= 0 || *maxOutput >= *contextWindow {
			return BadRequest("chat providers require max_output_tokens_k to be less than context_window_k")
		}
	} else if contextWindow != nil || maxOutput != nil {
		return BadRequest("token budgets are only valid for chat providers")
	}
	if isDefault && kind != "chat" {
		return BadRequest("only chat providers can be set as default")
	}
	if isDefault && !isEnabled {
		return Conflict("cannot create a disabled default provider")
	}
	if pricing != nil {
		unit, _ := pricing["unit"].(string)
		expected := map[string]string{"image": "generated_item", "video": "generated_second"}[kind]
		if expected == "" {
			return BadRequest("pricing is only supported for image and video providers")
		}
		if unit != expected {
			return BadRequest(fmt.Sprintf("%s provider pricing must use %s", kind, expected))
		}
	}
	return nil
}
func validatePublicURL(ctx context.Context, raw string) (string, error) {
	normalized, err := providerurl.Normalize(ctx, raw)
	if err != nil {
		return "", BadRequest(err.Error())
	}
	return normalized, nil
}

// The execution host never sees the principal behind this grant. Its audience
// and empty provider ID prevent it from authorizing model calls.
func (s ProviderService) IssueToolGrant(actor Actor, now time.Time) (string, error) {
	if actor.UserID == "" || actor.WorkspaceID == "" || actor.TenantID == "" {
		return "", Forbidden("missing tool principal")
	}
	raw, err := json.Marshal(domain.InvocationGrant{Version: "v1", Audience: "tools", UserID: actor.UserID, TenantID: actor.TenantID, WorkspaceID: actor.WorkspaceID, ExpiresAtUnix: now.Add(time.Hour).Unix()})
	if err != nil {
		return "", err
	}
	return s.Keys.Encrypt(string(raw))
}
func (s ProviderService) ResolveToolGrant(token string, now time.Time) (Actor, error) {
	raw, err := s.Keys.Decrypt(token)
	var g domain.InvocationGrant
	if err != nil || json.Unmarshal([]byte(raw), &g) != nil || g.Version != "v1" || g.ProviderID != "" || g.Audience != "tools" || g.UserID == "" || g.TenantID == "" || g.WorkspaceID == "" || g.ExpiresAtUnix <= now.Unix() {
		return Actor{}, Forbidden("invalid tool grant")
	}
	return Actor{UserID: g.UserID, TenantID: g.TenantID, WorkspaceID: g.WorkspaceID}, nil
}
