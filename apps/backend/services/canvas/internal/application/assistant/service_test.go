package assistant

import (
	"context"
	"errors"
	"testing"

	"github.com/example/monorepo/canvas/internal/application/projectaccess"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type assistantOwner struct{ Repository }

func (assistantOwner) AssistantOwner(context.Context, string) (Binding, error) {
	return Binding{TenantID: "tenant", WorkspaceID: "workspace", ProjectID: "project", CanvasID: "canvas"}, nil
}

type actorRoles struct {
	sessionhost.TurnCapabilityResolver
}

func (actorRoles) ResolveWorkspaceRole(_ context.Context, actor sessionhost.AuthContext) (string, error) {
	if actor.TenantID != "tenant" || actor.WorkspaceID != "workspace" {
		return "", ErrMissing
	}
	switch actor.UserID {
	case "admin":
		return "workspace_admin", nil
	case "member":
		return "member", nil
	default:
		return "", ErrMissing
	}
}

type noProjectAccess struct{}

func (noProjectAccess) Check(context.Context, string, *string, string, string) error {
	return projectaccess.ErrForbidden
}

func TestRenewAssistantRechecksActorBeforeProjectAccess(t *testing.T) {
	s := Service{Store: assistantOwner{}, Capabilities: actorRoles{}, Access: projectaccess.NewAuthorizer(projectaccess.GatewayPermissions{}, noProjectAccess{})}
	for _, tc := range []struct {
		user string
		want error
	}{{"admin", nil}, {"member", projectaccess.ErrForbidden}, {"revoked", ErrMissing}, {"", ErrMissing}} {
		scope, b, err := s.Authorize(t.Context(), "session", sessionhost.AuthContext{UserID: tc.user, WorkspaceRole: "workspace_admin"}, true, true)
		if !errors.Is(err, tc.want) {
			t.Fatalf("%s: %v, want %v", tc.user, err, tc.want)
		}
		if err == nil && (scope.WorkspaceRole != "workspace_admin" || b.Selections[0].Bindings["canvas_id"] != "canvas") {
			t.Fatalf("missing authority or binding: %+v %+v", scope, b)
		}
	}
}
