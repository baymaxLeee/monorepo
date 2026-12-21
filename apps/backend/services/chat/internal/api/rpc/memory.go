package rpcapi

import (
	"context"
	"errors"

	"github.com/example/monorepo/chat/internal/application"
	chatv1 "github.com/example/monorepo/inner-api-go/gen/chat/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type server struct {
	chatv1.UnimplementedMemoryServiceServer
	service *application.Service
}

func New(service *application.Service, token string) *grpc.Server {
	auth := innerruntime.AuthorizeFunc(func(caller, method string) bool {
		return caller == "runtime" && (method == chatv1.MemoryService_ReadMemory_FullMethodName || method == chatv1.MemoryService_WriteMemory_FullMethodName)
	})
	s := innerruntime.NewServer(innerruntime.ServerOptions{Authenticator: innerruntime.TokenAuthenticator(map[string]string{"runtime": token}), Authorizer: auth})
	chatv1.RegisterMemoryServiceServer(s, &server{service: service})
	return s
}

func memoryError(err error) error {
	var issue *application.Error
	if errors.As(err, &issue) {
		if issue.Status == 400 {
			return status.Error(codes.InvalidArgument, "invalid memory request")
		}
		if issue.Status == 403 || issue.Status == 404 || issue.Status == 401 {
			return status.Error(codes.PermissionDenied, "memory unavailable")
		}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return status.FromContextError(err).Err()
	}
	return status.Error(codes.Internal, "memory operation failed")
}

func (s *server) ReadMemory(ctx context.Context, req *chatv1.ReadMemoryRequest) (*chatv1.ReadMemoryResponse, error) {
	doc, err := s.service.ReadSessionMemory(ctx, req.SessionId, req.Slot)
	if err != nil {
		return nil, memoryError(err)
	}
	if doc == nil {
		return &chatv1.ReadMemoryResponse{}, nil
	}
	return &chatv1.ReadMemoryResponse{Version: doc.Version, Content: doc.Content}, nil
}

func (s *server) WriteMemory(ctx context.Context, req *chatv1.WriteMemoryRequest) (*chatv1.WriteMemoryResponse, error) {
	version, err := s.service.WriteSessionMemory(ctx, req.SessionId, application.MemoryDocument{Slot: req.Slot, Version: req.ExpectedVersion, Content: req.Content})
	if err != nil {
		return nil, memoryError(err)
	}
	return &chatv1.WriteMemoryResponse{Applied: version != ""}, nil
}
