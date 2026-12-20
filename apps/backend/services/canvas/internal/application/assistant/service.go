package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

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
	ClaimAssistant(context.Context, string, time.Duration) (string, error)
	SettleAssistant(context.Context, string, string, bool) error
	AssistantOwner(context.Context, string) (Binding, error)
}

type SessionCreator interface {
	Establish(context.Context, string, json.RawMessage) (map[string]any, error)
}

type Service struct {
	Store        Repository
	Access       projectaccess.Checker
	Sessions     SessionCreator
	Capabilities sessionhost.TurnCapabilityResolver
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
		provider, err := s.Capabilities.ResolveProvider(ctx, scope, start.ProviderID)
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
	// Other senders wait for the same durable reservation. The database owns
	// lease time. A crash can only replay the original request ID and settings.
	for len(b.Creation) != 0 {
		token, err := s.Store.ClaimAssistant(ctx, b.SessionID, initializationLease)
		if err != nil {
			return Result{}, err
		}
		if token != "" {
			call, cancel := context.WithTimeout(ctx, initializationLease)
			callErr := s.createSession(call, scope, b)
			cancel()
			settle, release := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			settleErr := s.Store.SettleAssistant(settle, b.SessionID, token, callErr == nil)
			release()
			if err = errors.Join(callErr, settleErr); err != nil {
				return Result{}, err
			}
			break
		}
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
		current, err := lookup()
		if err != nil {
			return Result{}, err
		}
		if current.SessionID != b.SessionID {
			return Result{}, ErrMissing
		}
		b = current
	}
	return Result{ID: b.SessionID}, nil
}

const initializationLease = time.Minute

func (s Service) createSession(ctx context.Context, scope sessionhost.AuthContext, b Binding) error {
	var settings creation
	if err := json.Unmarshal(b.Creation, &settings); err != nil {
		return err
	}
	settings.RequestID = b.SessionID
	raw, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	command, err := sessionhost.EncodeCreation(nil, raw)
	if err != nil {
		return err
	}
	detail, err := s.Sessions.Establish(ctx, scope.UserID, command)
	if err != nil {
		return err
	}
	if detail["id"] != b.SessionID {
		return errors.New("unexpected runtime session")
	}
	return nil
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
	}
	if scope.UserID == "" || scope.TenantID != b.TenantID || scope.WorkspaceID != b.WorkspaceID {
		return scope, result, ErrMissing
	}
	if internal {
		scope.WorkspaceRole, err = s.Capabilities.ResolveWorkspaceRole(ctx, scope)
		if err != nil {
			return scope, result, err
		}
		ctx = requestcontext.WithMetadata(ctx, requestcontext.Metadata{TenantID: b.TenantID, WorkspaceID: b.WorkspaceID, UserID: scope.UserID, WorkspaceRole: scope.WorkspaceRole, Service: "canvas", Action: "RenewAssistant", IdentityType: "service"})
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
