// Package sessionhost adapts the internal runtime protocol for authenticated product hosts.
package sessionhost

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"
)

type Binding struct {
	ID, RuntimeSessionID string
	Product              string
	Resources            ResourceBindings
}

type AuthContext struct {
	UserID        string
	TenantID      string
	WorkspaceID   string
	WorkspaceRole string
}

// Only product-owned resource identifiers cross this boundary. Never accept them from the public request.
type ResourceBindings map[string]map[string]string
type ResourceGrants map[string]ResourceGrant
type ResourceGrant struct {
	Token     string            `json:"token"`
	ExpiresAt time.Time         `json:"expiresAt"`
	Bindings  map[string]string `json:"bindings,omitempty"`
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

type RuntimeProviderCapability struct {
	ToolGrant          string `json:"-"`
	ID                 string `json:"id"`
	Model              string `json:"model"`
	BaseURL            string `json:"baseUrl"`
	AccessToken        string `json:"accessToken"`
	ContextWindow      int    `json:"contextWindow"`
	MaxOutputTokens    int    `json:"maxOutputTokens"`
	SupportsImageInput bool   `json:"supportsImageInput"`
	ProviderKind       string `json:"providerKind,omitempty"`
}

// MemoryContext carries the bounded preference document and topic titles only.
type MemoryContext struct {
	Personal *string  `json:"personal"`
	Topics   []string `json:"topics"`
}

type TurnCapabilities struct {
	Provider       RuntimeProviderCapability `json:"provider"`
	ToolGrant      string                    `json:"toolGrant"`
	ResourceGrants ResourceGrants            `json:"resourceGrants"`
	Skills         []map[string]any          `json:"skills"`
	Memory         *MemoryContext            `json:"memory"`
}

type TurnCapabilityResolver interface {
	ResolveWorkspaceRole(context.Context, AuthContext) (string, error)
	ResolveTurn(context.Context, AuthContext, *string, ResourceBindings) (TurnCapabilities, error)
	ResolveProvider(context.Context, AuthContext, *string) (RuntimeProviderCapability, error)
	IssueResources(AuthContext, ResourceBindings) (ResourceGrants, error)
}

type Error struct {
	Status  int
	Code    string
	Message string
}

func (err *Error) Error() string { return err.Message }

func BadRequest(message string) error {
	return &Error{Status: http.StatusBadRequest, Code: "bad_request", Message: message}
}

type RuntimeResponseError struct {
	Response *http.Response
}

func (err *RuntimeResponseError) Error() string {
	return fmt.Sprintf("Runtime request failed with status %d", err.Response.StatusCode)
}
