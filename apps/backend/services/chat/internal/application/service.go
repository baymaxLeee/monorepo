package application

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type Service struct {
	repository   Repository
	runtime      RuntimeClient
	capabilities TurnCapabilityResolver
}

func NewService(repository Repository, runtime RuntimeClient, capabilities ...TurnCapabilityResolver) *Service {
	var resolver TurnCapabilityResolver
	if len(capabilities) > 0 {
		resolver = capabilities[0]
	}
	return &Service{repository: repository, runtime: runtime, capabilities: resolver}
}

func (service *Service) Ping(ctx context.Context) error { return service.repository.Ping(ctx) }
func (service *Service) Close()                         { service.repository.Close() }

func (service *Service) resolveConversationProvider(
	ctx context.Context,
	scope AuthContext,
	requested *string,
) (RuntimeProviderCapability, error) {
	if service.capabilities == nil {
		return RuntimeProviderCapability{}, errors.New("Runtime provider capability resolver is not configured")
	}
	provider, err := service.capabilities.ResolveProvider(ctx, scope, requested)
	if err != nil {
		return RuntimeProviderCapability{}, err
	}
	if strings.TrimSpace(provider.ID) == "" || strings.TrimSpace(provider.Model) == "" {
		return RuntimeProviderCapability{}, errors.New("resolved Runtime provider binding is incomplete")
	}
	if requested != nil && provider.ID != *requested {
		return RuntimeProviderCapability{}, errors.New("resolved Runtime provider does not match the requested binding")
	}
	return provider, nil
}

func (service *Service) List(ctx context.Context, scope AuthContext, cursor string) (ConversationPage, error) {
	const pageSize = 40
	var after *ConversationCursor
	if cursor != "" {
		if len(cursor) > 256 {
			return ConversationPage{}, BadRequest("invalid conversation cursor")
		}
		var anchor ConversationCursor
		raw, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil || json.Unmarshal(raw, &anchor) != nil || anchor.UpdatedAt.IsZero() || anchor.ID == "" || len(anchor.ID) > 64 {
			return ConversationPage{}, BadRequest("invalid conversation cursor")
		}
		after = &anchor
	}
	items, err := service.repository.List(ctx, scope, after, pageSize+1)
	if err != nil {
		return ConversationPage{}, err
	}
	page := ConversationPage{Items: items}
	if page.Items == nil {
		page.Items = []ConversationSummary{}
	}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		tail := page.Items[pageSize-1]
		data, err := json.Marshal(ConversationCursor{UpdatedAt: tail.UpdatedAt.UTC(), ID: tail.ID})
		if err != nil {
			return ConversationPage{}, err
		}
		next := base64.RawURLEncoding.EncodeToString(data)
		page.NextCursor = &next
	}
	if err := service.resolveTitles(ctx, scope, page.Items); err != nil {
		return ConversationPage{}, err
	}
	return page, nil
}

// The repository has already scoped these IDs to the caller. Only explicit names live in Chat.
func (service *Service) resolveTitles(ctx context.Context, scope AuthContext, items []ConversationSummary) error {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if item.Title == "" {
			ids = append(ids, item.RuntimeSessionID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	titles, err := service.runtime.Titles(ctx, scope.UserID, ids)
	if err != nil {
		return err
	}
	for i, item := range items {
		automatic, _ := titles[item.RuntimeSessionID].(string)
		items[i].Title = displayTitle(item.Title, automatic)
	}
	return nil
}

func (service *Service) Create(ctx context.Context, scope AuthContext, input CreateConversationInput) (map[string]any, error) {
	provider, err := service.resolveConversationProvider(ctx, scope, input.ProviderID)
	if err != nil {
		return nil, err
	}
	intent, err := createConversationIntent(input, provider)
	if err != nil {
		return nil, err
	}
	product, runtimeValue, err := service.establishConversation(ctx, scope, intent)
	if err != nil {
		return nil, err
	}
	return ProjectConversation(product, runtimeValue), nil
}

func (service *Service) Get(ctx context.Context, scope AuthContext, conversationID string) (map[string]any, error) {
	product, err := service.requireReadyConversation(ctx, scope, conversationID)
	if err != nil {
		return nil, err
	}
	runtimeValue, err := service.runtime.Detail(ctx, scope.UserID, product.binding())
	if err != nil {
		return nil, err
	}
	return ProjectConversation(*product, runtimeValue), nil
}

func (service *Service) Update(ctx context.Context, scope AuthContext, conversationID, title string) (map[string]any, error) {
	if _, err := service.requireReadyConversation(ctx, scope, conversationID); err != nil {
		return nil, err
	}
	product, err := service.repository.UpdateTitle(ctx, scope, conversationID, title)
	if err != nil {
		return nil, err
	}
	if product == nil {
		return nil, NotFound("conversation not found")
	}
	return PublicConversation(*product), nil
}

func (service *Service) Delete(ctx context.Context, scope AuthContext, conversationID string) error {
	existing, err := service.repository.Get(ctx, scope, conversationID)
	if err != nil {
		return err
	}
	if existing == nil {
		return NotFound("conversation not found")
	}
	if existing.State == ConversationCreating {
		return Conflict("conversation_creating", "conversation is still being created")
	}
	product, err := service.repository.BeginDelete(ctx, scope, conversationID)
	if err != nil {
		return err
	}
	if product == nil {
		return Conflict("conversation_delete_conflict", "conversation cannot enter deleting state")
	}
	if err := service.runtime.Delete(ctx, scope.UserID, product.binding()); err != nil {
		return service.sagaFailure(ctx, scope, *product, err)
	}
	if err := service.repository.CompleteDelete(ctx, scope, product.ID, product.RuntimeSessionID); err != nil {
		return service.sagaFailure(ctx, scope, *product, err)
	}
	return nil
}

func (service *Service) Fork(ctx context.Context, scope AuthContext, conversationID, messageID, requestID string) (map[string]any, error) {
	source, err := service.requireReadyConversation(ctx, scope, conversationID)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(map[string]string{"message_id": messageID, "request_id": requestID})
	if err != nil {
		return nil, err
	}
	binding := source.binding()
	runtimeRequest, err := sessionhost.EncodeCreation(&binding, body)
	if err != nil {
		return nil, err
	}
	summaries := []ConversationSummary{{RuntimeSessionID: source.RuntimeSessionID, Title: source.Title}}
	if err := service.resolveTitles(ctx, scope, summaries); err != nil {
		return nil, err
	}
	title := summaries[0].Title
	runes := []rune(title)
	if len(runes) > 190 {
		title = string(runes[:190])
	}
	title += " · 分支"
	sourceConversationID := source.ID
	sourceMessageID := messageID
	intent := ConversationIntent{
		Operation: ConversationFork,
		Input: CreateConversationInput{
			RequestID: requestID,
			Title:     &title,
		},
		CreateFingerprint:    fingerprintConversationIntent(runtimeRequest),
		RuntimeRequest:       runtimeRequest,
		SourceConversationID: &sourceConversationID,
		SourceMessageID:      &sourceMessageID,
	}
	product, fork, err := service.establishConversation(ctx, scope, intent)
	if err != nil {
		return nil, err
	}
	if value, ok := fork["source_message_id"].(string); ok && value != "" {
		sourceMessageID = value
	}
	return map[string]any{"id": product.ID, "source_conversation_id": source.ID, "source_message_id": sourceMessageID}, nil
}

// AuthorizeSession resolves the current binding for every request, including recovery.
func (service *Service) AuthorizeSession(ctx context.Context, scope AuthContext, id string, start bool) (sessionhost.Binding, *sessionhost.MemoryContext, error) {
	product, err := service.requireReadyConversation(ctx, scope, id)
	if err != nil {
		return sessionhost.Binding{}, nil, err
	}
	var memory *sessionhost.MemoryContext
	if start {
		memory, err = service.repository.RecallMemory(ctx, scope)
		if err != nil {
			return sessionhost.Binding{}, nil, err
		}
	}
	return product.binding(), memory, nil
}

func (service *Service) RecordAdmission(ctx context.Context, scope AuthContext, id string, at time.Time) error {
	updateCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return service.repository.RecordActivity(updateCtx, scope, id, at)
}

func createConversationIntent(input CreateConversationInput, provider RuntimeProviderCapability) (ConversationIntent, error) {
	identityBody, err := json.Marshal(struct {
		RequestID         string  `json:"request_id"`
		ProviderID        *string `json:"provider_id,omitempty"`
		ReasoningEffort   *string `json:"reasoning_effort,omitempty"`
		AuthorizationMode *string `json:"authorization_mode,omitempty"`
	}{
		RequestID: input.RequestID, ProviderID: input.ProviderID, ReasoningEffort: input.ReasoningEffort,
		AuthorizationMode: input.AuthorizationMode,
	})
	if err != nil {
		return ConversationIntent{}, err
	}
	identityRequest, err := sessionhost.EncodeCreation(nil, identityBody)
	if err != nil {
		return ConversationIntent{}, err
	}
	runtimeBody, err := json.Marshal(struct {
		RequestID         string  `json:"request_id"`
		ProviderID        string  `json:"provider_id"`
		Model             string  `json:"model"`
		ReasoningEffort   *string `json:"reasoning_effort,omitempty"`
		AuthorizationMode *string `json:"authorization_mode,omitempty"`
	}{
		RequestID: input.RequestID, ProviderID: provider.ID, Model: provider.Model,
		ReasoningEffort: input.ReasoningEffort, AuthorizationMode: input.AuthorizationMode,
	})
	if err != nil {
		return ConversationIntent{}, err
	}
	runtimeRequest, err := sessionhost.EncodeCreation(nil, runtimeBody)
	if err != nil {
		return ConversationIntent{}, err
	}
	return ConversationIntent{
		Operation:         ConversationCreate,
		Input:             input,
		CreateFingerprint: fingerprintConversationIntent(identityRequest),
		RuntimeRequest:    runtimeRequest,
	}, nil
}

func fingerprintConversationIntent(request json.RawMessage) string {
	return fmt.Sprintf("%x", sha256.Sum256(request))
}

func (service *Service) establishConversation(
	ctx context.Context,
	scope AuthContext,
	intent ConversationIntent,
) (Conversation, map[string]any, error) {
	product, err := service.repository.Reserve(ctx, scope, intent)
	if err != nil {
		return Conversation{}, nil, err
	}
	runtimeValue, err := service.runtime.Establish(ctx, scope.UserID, product.RuntimeRequest)
	if err != nil {
		return Conversation{}, nil, service.sagaFailure(ctx, scope, product, err)
	}
	runtimeSessionID, ok := runtimeValue["id"].(string)
	if !ok || runtimeSessionID == "" {
		failure := errors.New("Runtime Session response has no id")
		return Conversation{}, nil, service.sagaFailure(ctx, scope, product, failure)
	}
	bound, err := service.repository.BindRuntimeSession(ctx, scope, product.ID, runtimeSessionID)
	if err != nil {
		return Conversation{}, nil, service.sagaFailure(ctx, scope, product, err)
	}
	return bound, runtimeValue, nil
}

func (service *Service) sagaFailure(ctx context.Context, scope AuthContext, product Conversation, cause error) error {
	if err := service.repository.RecordSagaFailure(ctx, scope, product.ID, product.State, cause); err != nil {
		return errors.Join(cause, fmt.Errorf("record conversation saga failure: %w", err))
	}
	return cause
}

func (service *Service) requireReadyConversation(ctx context.Context, scope AuthContext, conversationID string) (*Conversation, error) {
	product, err := service.repository.Get(ctx, scope, conversationID)
	if err != nil {
		return nil, err
	}
	if product == nil {
		return nil, NotFound("conversation not found")
	}
	if product.State == ConversationCreating {
		return nil, Conflict("conversation_creating", "conversation is still being created")
	}
	if product.State == ConversationDeleting {
		return nil, Conflict("conversation_deleting", "conversation is being deleted")
	}
	if product.State != ConversationReady || product.RuntimeSessionID == "" {
		return nil, Conflict("conversation_not_ready", "conversation is not ready")
	}
	return product, nil
}

func PublicConversation(product Conversation) map[string]any {
	return map[string]any{
		"id": product.ID, "user_id": product.UserID, "tenant_id": product.TenantID, "workspace_id": product.WorkspaceID,
		"title":      displayTitle(product.Title, ""),
		"created_at": isoMilliseconds(product.CreatedAt), "updated_at": isoMilliseconds(product.UpdatedAt),
	}
}

func isoMilliseconds(value time.Time) string {
	return value.UTC().Format("2006-01-02T15:04:05.000Z")
}

// ResolveStepProvider renews the selected model for an authenticated Runtime caller.
// The Chat-owned mapping supplies the product scope, including on another replica.
func (service *Service) ResolveStepProvider(ctx context.Context, sessionID, providerID string) (RuntimeProviderCapability, error) {
	scope, err := service.renewSessionOwner(ctx, sessionID)
	if err != nil {
		return RuntimeProviderCapability{}, err
	}
	return service.capabilities.ResolveProvider(ctx, scope, &providerID)
}

func (service *Service) renewSessionOwner(ctx context.Context, sessionID string) (AuthContext, error) {
	if service.capabilities == nil {
		return AuthContext{}, errors.New("session capability resolver unavailable")
	}
	scope, err := service.repository.StepProviderOwner(ctx, sessionID)
	if err != nil {
		return AuthContext{}, err
	}
	scope.WorkspaceRole, err = service.capabilities.ResolveWorkspaceRole(ctx, scope)
	if err != nil {
		return AuthContext{}, err
	}
	return scope, nil
}

// ResolveTurnCapabilities renews all secret-bearing authority from the
// Chat-owned Session mapping and current workspace configuration.
func (service *Service) ResolveTurnCapabilities(
	ctx context.Context,
	sessionID string,
	providerID string,
) (TurnCapabilities, error) {
	scope, err := service.renewSessionOwner(ctx, sessionID)
	if err != nil {
		return TurnCapabilities{}, err
	}
	memory, err := service.repository.RecallMemory(ctx, scope)
	if err != nil {
		return TurnCapabilities{}, err
	}
	capabilities, err := service.capabilities.ResolveTurn(ctx, scope, &providerID, nil)
	if err != nil {
		return TurnCapabilities{}, err
	}
	capabilities.Memory = memory
	return capabilities, nil
}
