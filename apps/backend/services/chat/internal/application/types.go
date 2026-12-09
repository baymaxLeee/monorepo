package application

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"
)

type AuthContext struct {
	UserID        string
	TenantID      string
	WorkspaceID   string
	WorkspaceRole string
}

type Conversation struct {
	ID                   string
	State                ConversationState
	Operation            ConversationOperation
	RuntimeSessionID     string
	CreateRequestID      string
	CreateFingerprint    string
	RuntimeRequest       json.RawMessage
	SourceConversationID *string
	SourceMessageID      *string
	UserID               string
	TenantID             string
	WorkspaceID          string
	Title                string
	PluginSelections     []ConversationPluginSelection
	PluginBindingsSource PluginBindingsSource
	AttemptCount         int
	NextAttemptAt        time.Time
	LastError            *string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

type ConversationSummary struct {
	RuntimeSessionID string    `json:"-"`
	ID               string    `json:"id"`
	Title            string    `json:"title"`
	UpdatedAt        time.Time `json:"updated_at"`
}

type ConversationCursor struct {
	UpdatedAt time.Time `json:"at"`
	ID        string    `json:"id"`
}

type ConversationPage struct {
	Items      []ConversationSummary `json:"items"`
	NextCursor *string               `json:"next_cursor"`
}

type ConversationState string

const (
	ConversationCreating ConversationState = "creating"
	ConversationReady    ConversationState = "ready"
	ConversationDeleting ConversationState = "deleting"
)

type ConversationOperation string

const (
	ConversationCreate ConversationOperation = "create"
	ConversationFork   ConversationOperation = "fork"
)

type CreateConversationInput struct {
	RequestID            string                        `json:"request_id"`
	Title                *string                       `json:"title,omitempty"`
	ProviderID           *string                       `json:"provider_id,omitempty"`
	ReasoningEffort      *string                       `json:"reasoning_effort,omitempty"`
	AuthorizationMode    *string                       `json:"authorization_mode,omitempty"`
	PluginSelections     []ConversationPluginSelection `json:"plugin_selections,omitempty"`
	PluginBindingsSource PluginBindingsSource          `json:"-"`
}

type CreateCanvasConversationInput struct {
	RequestID       string  `json:"request_id"`
	Title           *string `json:"title,omitempty"`
	ProviderID      *string `json:"provider_id,omitempty"`
	ReasoningEffort *string `json:"reasoning_effort,omitempty"`
	ProjectID       string  `json:"project_id"`
	CanvasID        string  `json:"canvas_id"`
}

// ConversationPluginSelection stores only trusted product-host resource
// bindings. Endpoint, header, credential, release and tool policy data never
// enter Chat persistence.
type ConversationPluginSelection struct {
	PluginID string            `json:"plugin_id"`
	Bindings map[string]string `json:"bindings,omitempty"`
}

type PluginBindingsSource string

const (
	PluginBindingsNone          PluginBindingsSource = "none"
	PluginBindingsTrustedCanvas PluginBindingsSource = "trusted-canvas-host"
	PluginBindingsLegacy        PluginBindingsSource = "legacy-untrusted"
)

type ConversationIntent struct {
	Operation               ConversationOperation
	Input                   CreateConversationInput
	CreateFingerprint       string
	LegacyCreateFingerprint string
	RuntimeRequest          json.RawMessage
	SourceConversationID    *string
	SourceMessageID         *string
}

type Repository interface {
	StepProviderOwner(context.Context, string) (AuthContext, error)
	FeedbackRepository
	Ping(context.Context) error
	Reserve(context.Context, AuthContext, ConversationIntent) (Conversation, error)
	BindRuntimeSession(context.Context, AuthContext, string, string) (Conversation, error)
	RecordSagaFailure(context.Context, AuthContext, string, ConversationState, error) error
	List(context.Context, AuthContext, *ConversationCursor, int32) ([]ConversationSummary, error)
	Get(context.Context, AuthContext, string) (*Conversation, error)
	RecordActivity(context.Context, AuthContext, string, time.Time) error
	UpdateTitle(context.Context, AuthContext, string, string) (*Conversation, error)
	BeginDelete(context.Context, AuthContext, string) (*Conversation, error)
	CompleteDelete(context.Context, AuthContext, string, string) error
	Close()
}

type RuntimeRequest struct {
	Method              string
	Path                string
	Headers             http.Header
	Body                io.Reader
	AuthenticatedUserID string
}

type RuntimeClient interface {
	Do(context.Context, RuntimeRequest) (*http.Response, error)
}

type InteractionResponseValue struct {
	OptionID *string         `json:"optionId,omitempty"`
	Text     *string         `json:"text,omitempty"`
	Data     json.RawMessage `json:"data,omitempty"`
}

type InteractionResponseInput struct {
	SourceSessionID  string                    `json:"source_session_id"`
	SubjectRevision int64                     `json:"subject_revision"`
	IdempotencyKey  string                    `json:"idempotency_key"`
	Value           *InteractionResponseValue `json:"value,omitempty"`
}

type RuntimeProviderCapability struct {
	ID                 string `json:"id"`
	Model              string `json:"model"`
	BaseURL            string `json:"baseUrl"`
	AccessToken        string `json:"accessToken"`
	ContextWindow      int    `json:"contextWindow"`
	MaxOutputTokens    int    `json:"maxOutputTokens"`
	SupportsImageInput bool   `json:"supportsImageInput"`
	ProviderKind       string `json:"providerKind,omitempty"`
}

type RuntimeProviderPricing struct {
	Currency        string `json:"currency"`
	Unit            string `json:"unit"`
	UnitPriceMicros int64  `json:"unitPriceMicros"`
}

type RuntimeMediaProviderCapability struct {
	ID              string                  `json:"id"`
	Model           string                  `json:"model"`
	BaseURL         string                  `json:"baseUrl"`
	AccessToken     string                  `json:"accessToken"`
	ContextWindow   int                     `json:"contextWindow"`
	MaxOutputTokens int                     `json:"maxOutputTokens"`
	Pricing         *RuntimeProviderPricing `json:"pricing"`
	ProviderKind    string                  `json:"providerKind"`
	IsDefault       bool                    `json:"isDefault"`
}

type RuntimeMediaCapabilities struct {
	Providers []RuntimeMediaProviderCapability `json:"providers"`
}

type TurnCapabilities struct {
	Provider RuntimeProviderCapability `json:"provider"`
	Media    RuntimeMediaCapabilities  `json:"media"`
	Plugins  map[string]any            `json:"plugins"`
	Skills   []map[string]any          `json:"skills"`
	Memories []UserMemory              `json:"memories"`
}

type TurnCapabilityResolver interface {
	ResolveTurn(context.Context, AuthContext, *string, []ConversationPluginSelection) (TurnCapabilities, error)
	ResolveProvider(context.Context, AuthContext, *string) (RuntimeProviderCapability, error)
	ResolveMedia(context.Context, AuthContext) (RuntimeMediaCapabilities, error)
	ResolvePlugins(context.Context, AuthContext, []ConversationPluginSelection) (map[string]any, error)
}
