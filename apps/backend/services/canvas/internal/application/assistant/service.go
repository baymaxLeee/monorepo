package assistant

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/example/monorepo/canvas/internal/application/projectaccess"
	"github.com/example/monorepo/canvas/internal/application/requestcontext"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

var ErrMissing = errors.New("canvas assistant not found")

type Binding struct {
	ProjectID, CanvasID, TenantID, WorkspaceID, SessionID string
	Creation                                              json.RawMessage
}

type Repository interface {
	LookupAssistant(context.Context, sessionhost.AuthContext, string, string) (Binding, error)
	ReserveAssistant(context.Context, string, string, json.RawMessage) error
	InitializeAssistant(context.Context, string, func(context.Context, json.RawMessage) error) error
	AssistantOwner(context.Context, string) (Binding, error)
}

type Service struct {
	Store  Repository
	Access projectaccess.Checker
	Host   sessionhost.Host
}

type Start struct {
	ProviderID *string `json:"provider_id"`
	Effort     string  `json:"reasoning_effort,omitempty"`
	Mode       string  `json:"authorization_mode,omitempty"`
}

type creation struct {
	Start
	Model     string `json:"model"`
	RequestID string `json:"request_id,omitempty"`
}

type Result struct {
	ID string `json:"id,omitempty"`
}

func (s Service) Binding(ctx context.Context, scope sessionhost.AuthContext, project, canvas string, start *Start) (Result, error) {
	access := projectaccess.AccessRead
	if start != nil {
		access = projectaccess.AccessUpdate
	}
	if err := s.Access.Check(ctx, scope.TenantID, &scope.WorkspaceID, scope.UserID, project, access); err != nil {
		return Result{}, err
	}
	lookup := func() (Binding, error) { return s.Store.LookupAssistant(ctx, scope, project, canvas) }
	b, err := lookup()
	if err != nil {
		return Result{}, err
	}
	if start == nil {
		if len(b.Creation) != 0 {
			return Result{}, nil
		}
		return Result{ID: b.SessionID}, nil
	}
	if b.SessionID == "" {
		if !slices.Contains([]string{"", "ask-for-approval", "risk-based-approval", "full-access"}, start.Mode) || !slices.Contains([]string{"", "none", "minimal", "low", "medium", "high", "xhigh", "max"}, start.Effort) {
			return Result{}, sessionhost.BadRequest("invalid assistant settings")
		}
		provider, err := s.Host.Capabilities.ResolveProvider(ctx, scope, start.ProviderID)
		if err != nil {
			return Result{}, err
		}
		settings := creation{Start: *start, Model: provider.Model}
		settings.ProviderID = &provider.ID
		frozen, err := json.Marshal(settings)
		if err != nil {
			return Result{}, err
		}
		if err = s.Store.ReserveAssistant(ctx, b.CanvasID, scope.UserID, frozen); err != nil {
			return Result{}, err
		}
		// Concurrent sends and retries always use the same persisted ID and non-secret settings.
		b, err = lookup()
		if err != nil {
			return Result{}, err
		}
		if b.SessionID == "" {
			return Result{}, ErrMissing
		}
	}
	if len(b.Creation) != 0 {
		err = s.Store.InitializeAssistant(ctx, b.SessionID, func(ctx context.Context, frozen json.RawMessage) error {
			var settings creation
			if err := json.Unmarshal(frozen, &settings); err != nil {
				return err
			}
			settings.RequestID = b.SessionID
			raw, err := json.Marshal(settings)
			if err != nil {
				return err
			}
			response, err := s.Host.Runtime.Do(ctx, sessionhost.RuntimeRequest{Method: http.MethodPost, Path: "/v1/sessions", Headers: http.Header{"Content-Type": {"application/json"}}, Body: bytes.NewReader(raw), AuthenticatedUserID: scope.UserID})
			if err != nil {
				return err
			}
			detail, err := sessionhost.RequireRuntimeJSON(response)
			if err != nil {
				return err
			}
			if detail["id"] != b.SessionID {
				return errors.New("unexpected runtime session")
			}
			return nil
		})
		if err != nil {
			return Result{}, err
		}
	}
	return Result{ID: b.SessionID}, nil
}

// Authorize resolves the resource on every request, including recovery. A session ID never grants access.
func (s Service) Authorize(ctx context.Context, id string, scope sessionhost.AuthContext, internal, write bool) (sessionhost.AuthContext, sessionhost.Binding, error) {
	var result sessionhost.Binding
	b, err := s.Store.AssistantOwner(ctx, id)
	if err != nil {
		return scope, result, err
	}
	if internal {
		scope.TenantID = b.TenantID
		scope.WorkspaceID = b.WorkspaceID
		ctx = requestcontext.WithMetadata(ctx, requestcontext.Metadata{TenantID: b.TenantID, WorkspaceID: b.WorkspaceID, UserID: scope.UserID, Service: "canvas", Action: "RenewAssistant", IdentityType: "service"})
	}
	if scope.UserID == "" || scope.TenantID != b.TenantID || scope.WorkspaceID != b.WorkspaceID {
		return scope, result, ErrMissing
	}
	access := projectaccess.AccessRead
	if write {
		access = projectaccess.AccessUpdate
	}
	if err = s.Access.Check(ctx, b.TenantID, &b.WorkspaceID, scope.UserID, b.ProjectID, access); err != nil {
		return scope, result, err
	}
	result = sessionhost.Binding{Product: "canvas", ID: id, RuntimeSessionID: id, Selections: []sessionhost.ConversationPluginSelection{{PluginID: "canvas@platform", Bindings: map[string]string{"project_id": b.ProjectID, "canvas_id": b.CanvasID}}}}
	return scope, result, nil
}
