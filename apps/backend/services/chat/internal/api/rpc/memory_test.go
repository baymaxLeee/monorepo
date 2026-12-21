package rpcapi

import (
	"context"
	"net"
	"strings"
	"testing"

	"github.com/example/monorepo/chat/internal/application"
	chatv1 "github.com/example/monorepo/inner-api-go/gen/chat/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type memoryRepo struct{ application.Repository }

func (memoryRepo) StepProviderOwner(_ context.Context, id string) (application.AuthContext, error) {
	if id != "root" {
		return application.AuthContext{}, application.NotFound("unknown session")
	}
	return application.AuthContext{UserID: "owner", WorkspaceID: "space", TenantID: "tenant"}, nil
}

func (memoryRepo) ReadMemoryDocument(_ context.Context, s application.AuthContext, slot string) (*application.MemoryDocument, error) {
	if s.UserID != "owner" || s.WorkspaceID != "space" || s.TenantID != "tenant" || s.WorkspaceRole != "member" {
		return nil, application.NotFound("not a member")
	}
	return &application.MemoryDocument{Slot: slot, Version: "v1", Content: "saved"}, nil
}

func (memoryRepo) WriteMemoryDocument(_ context.Context, s application.AuthContext, d application.MemoryDocument) (string, error) {
	if s.UserID != "owner" || s.WorkspaceRole != "member" {
		return "", application.NotFound("not a member")
	}
	if d.Version != "v1" {
		return "", nil
	}
	return "v2", nil
}

type resolver struct {
	application.TurnCapabilityResolver
}

func (resolver) ResolveWorkspaceRole(context.Context, application.AuthContext) (string, error) {
	return "member", nil
}

func TestOnlyRuntimeCanAccessCurrentOwnerMemory(t *testing.T) {
	ctx := t.Context()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := New(application.NewService(memoryRepo{}, nil, resolver{}), "test-credential")
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	client := func(caller string) chatv1.MemoryServiceClient {
		c, err := innerruntime.DialContext(ctx, listener.Addr().String(), innerruntime.ClientOptions{Caller: caller, Token: "test-credential"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return chatv1.NewMemoryServiceClient(c)
	}
	request := &chatv1.ReadMemoryRequest{SessionId: "root", Slot: "发布流程"}
	if _, err := client("canvas").ReadMemory(ctx, request); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("unauthorized caller: %v", err)
	}
	c := client("runtime")
	if resp, err := c.ReadMemory(ctx, request); err != nil || resp.Content != "saved" {
		t.Fatalf("read: %v %v", resp, err)
	}
	if _, err := c.ReadMemory(ctx, &chatv1.ReadMemoryRequest{SessionId: "child", Slot: "personal"}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("unknown session: %v", err)
	}
	for _, slot := range []string{"", "invalid\ntopic", strings.Repeat("a", 129)} {
		if _, err := c.ReadMemory(ctx, &chatv1.ReadMemoryRequest{SessionId: "root", Slot: slot}); status.Code(err) != codes.InvalidArgument {
			t.Fatalf("invalid topic: %v", err)
		}
	}
	for _, v := range []string{"v1", "stale"} {
		result, err := c.WriteMemory(ctx, &chatv1.WriteMemoryRequest{SessionId: "root", Slot: "发布流程", ExpectedVersion: v, Content: "fresh"})
		if err != nil || result.Applied != (v == "v1") {
			t.Fatalf("conditional write: %v %v", result, err)
		}
	}
}
