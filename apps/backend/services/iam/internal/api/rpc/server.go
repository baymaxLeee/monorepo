package rpc

import (
	"context"
	"errors"

	"github.com/example/monorepo/iam/internal/application"
	iamv1 "github.com/example/monorepo/inner-api-go/gen/iam/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type workspaceRoles interface {
	ResolveWorkspaceRole(context.Context, string, string, string) (string, error)
}

type server struct {
	iamv1.UnimplementedMembershipServiceServer
	roles workspaceRoles
}

func NewServer(tokens map[string]string, roles workspaceRoles) *grpc.Server {
	s := innerruntime.NewServer(innerruntime.ServerOptions{
		Authenticator: innerruntime.TokenAuthenticator(tokens),
		Authorizer: innerruntime.AuthorizeFunc(func(caller, method string) bool {
			return (caller == "chat" || caller == "canvas") && method == iamv1.MembershipService_ResolveWorkspaceRole_FullMethodName
		}),
	})
	iamv1.RegisterMembershipServiceServer(s, &server{roles: roles})
	return s
}

func (s *server) ResolveWorkspaceRole(ctx context.Context, req *iamv1.ResolveWorkspaceRoleRequest) (*iamv1.ResolveWorkspaceRoleResponse, error) {
	actor := req.GetActor()
	role, err := s.roles.ResolveWorkspaceRole(ctx, actor.GetTenantId(), actor.GetWorkspaceId(), actor.GetUserId())
	if errors.Is(err, application.ErrStoreNotActiveMember) {
		return nil, status.Error(codes.PermissionDenied, "active workspace membership required")
	}
	if err != nil {
		return nil, status.Error(codes.Internal, "workspace membership lookup failed")
	}
	return &iamv1.ResolveWorkspaceRoleResponse{WorkspaceRole: role}, nil
}
