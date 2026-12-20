// Package sessionhost adapts the internal runtime protocol for authenticated product hosts.
package sessionhost

import (
	"context"

	"fmt"
	"io"
	"net/http"
)

type Binding struct {
	ID, RuntimeSessionID string
	Product              string
	Selections           []ConversationPluginSelection
}

type AuthContext struct {
	UserID        string
	TenantID      string
	WorkspaceID   string
	WorkspaceRole string
}

type ConversationPluginSelection struct {
	PluginID string            `json:"plugin_id"`
	Bindings map[string]string `json:"bindings,omitempty"`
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

type TurnCapabilities struct {
	Provider  RuntimeProviderCapability `json:"provider"`
	ToolGrant string                    `json:"toolGrant"`
	Plugins   map[string]any            `json:"plugins"`
	Skills    []map[string]any          `json:"skills"`
	Memories  []UserMemory              `json:"memories"`
}

type TurnCapabilityResolver interface {
	ResolveWorkspaceRole(context.Context, AuthContext) (string, error)
	ResolveTurn(context.Context, AuthContext, *string, []ConversationPluginSelection) (TurnCapabilities, error)
	ResolveProvider(context.Context, AuthContext, *string) (RuntimeProviderCapability, error)
	ResolvePlugins(context.Context, AuthContext, []ConversationPluginSelection) (map[string]any, error)
}

type UserMemory struct {
	ID         string         `json:"id"`
	Category   MemoryCategory `json:"category"`
	Content    string         `json:"content"`
	Confidence int32          `json:"confidence"`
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

type MemoryCategory string
