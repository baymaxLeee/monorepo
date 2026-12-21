package application

import (
	"context"
	"encoding/json"
	"time"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type AuthContext = sessionhost.AuthContext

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

	AttemptCount  int
	NextAttemptAt time.Time
	LastError     *string
	CreatedAt     time.Time
	UpdatedAt     time.Time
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
	RequestID         string  `json:"request_id"`
	Title             *string `json:"title,omitempty"`
	ProviderID        *string `json:"provider_id,omitempty"`
	ReasoningEffort   *string `json:"reasoning_effort,omitempty"`
	AuthorizationMode *string `json:"authorization_mode,omitempty"`
}

type ResourceBindings = sessionhost.ResourceBindings
type ResourceGrants = sessionhost.ResourceGrants
type ConversationIntent struct {
	Operation            ConversationOperation
	Input                CreateConversationInput
	CreateFingerprint    string
	RuntimeRequest       json.RawMessage
	SourceConversationID *string
	SourceMessageID      *string
}

type Repository interface {
	MemoryRepository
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

type RuntimeClient interface {
	Titles(context.Context, string, []string) (map[string]any, error)
	Establish(context.Context, string, json.RawMessage) (map[string]any, error)
	Detail(context.Context, string, sessionhost.Binding) (map[string]any, error)
	Delete(context.Context, string, sessionhost.Binding) error
	Feedback(context.Context, string, sessionhost.Binding, string) (json.RawMessage, error)
}

type InteractionResponseValue struct {
	OptionID *string         `json:"optionId,omitempty"`
	Text     *string         `json:"text,omitempty"`
	Data     json.RawMessage `json:"data,omitempty"`
}

type InteractionResponseInput struct {
	SourceSessionID string                    `json:"source_session_id"`
	SubjectRevision int64                     `json:"subject_revision"`
	IdempotencyKey  string                    `json:"idempotency_key"`
	Value           *InteractionResponseValue `json:"value,omitempty"`
}

type RuntimeProviderCapability = sessionhost.RuntimeProviderCapability
type TurnCapabilities = sessionhost.TurnCapabilities
type TurnCapabilityResolver = sessionhost.TurnCapabilityResolver
