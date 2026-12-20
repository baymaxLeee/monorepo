package rpc

import (
	"context"
	"net"
	"testing"

	"github.com/example/monorepo/iam/internal/application"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
	iamv1 "github.com/example/monorepo/inner-api-go/gen/iam/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type membershipStore struct{ application.WorkspaceStore }

func (membershipStore) ActiveMembership(_ context.Context, userID, workspaceID string) (application.MembershipRow, error) {
	if userID != "user" || workspaceID != "workspace" {
		return application.MembershipRow{}, application.ErrStoreNotFound
	}
	return application.MembershipRow{TenantID: "tenant", WorkspaceID: "workspace", Role: "member", Status: "active"}, nil
}

func TestWorkspaceRoleRequiresProductCallerAndExactActiveScope(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	service := application.NewWorkspaceService(membershipStore{}, application.WorkspaceConfig{}, nil)
	server := NewServer(map[string]string{"chat": "first", "canvas": "second", "runtime": "third"}, service)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	for _, tc := range []struct {
		caller, token, tenant, workspace, user string
		want                                   codes.Code
	}{
		{"chat", "first", "tenant", "workspace", "user", codes.OK},
		{"canvas", "second", "tenant", "workspace", "user", codes.OK},
		{"runtime", "third", "tenant", "workspace", "user", codes.PermissionDenied},
		{"chat", "second", "tenant", "workspace", "user", codes.Unauthenticated},
		{"chat", "first", "other", "workspace", "user", codes.PermissionDenied},
		{"chat", "first", "tenant", "other", "user", codes.PermissionDenied},
		{"canvas", "second", "tenant", "workspace", "other", codes.PermissionDenied},
		{"chat", "first", "tenant", "workspace", "", codes.PermissionDenied},
	} {
		conn, err := innerruntime.DialContext(t.Context(), listener.Addr().String(), innerruntime.ClientOptions{Caller: tc.caller, Token: tc.token})
		if err != nil {
			t.Fatal(err)
		}
		client := iamv1.NewMembershipServiceClient(conn)
		result, err := client.ResolveWorkspaceRole(t.Context(), &iamv1.ResolveWorkspaceRoleRequest{Actor: &commonv1.ActorContext{UserId: tc.user, TenantId: tc.tenant, WorkspaceId: tc.workspace}})
		_ = conn.Close()
		if status.Code(err) != tc.want || (err == nil && result.GetWorkspaceRole() != "member") {
			t.Fatalf("%s: got %v %v, want %v", tc.caller, result, err, tc.want)
		}
	}
}
