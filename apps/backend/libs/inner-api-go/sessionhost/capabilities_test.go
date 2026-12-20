package sessionhost

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"

	adminv1 "github.com/example/monorepo/inner-api-go/gen/admin/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

type pluginClientStub struct {
	mu                   sync.Mutex
	response             *adminv1.ResolveAgentPluginsResponse
	resolveErrors        []error
	requests             []*adminv1.ResolveAgentPluginsRequest
	configurations       []*adminv1.GetAgentPluginRuntimeConfigurationResponse
	listCalls            int
	configurationStarted chan struct{}
	configurationRelease chan struct{}
	startOnce            sync.Once
}

func TestAdminRPCErrorExposesDependencyFailuresWithoutLeakingGRPCDetails(t *testing.T) {
	tests := []struct {
		code       codes.Code
		wantStatus int
		wantCode   string
	}{
		{codes.PermissionDenied, 403, "capability_forbidden"},
		{codes.Unauthenticated, 401, "capability_unauthorized"},
		{codes.Aborted, 409, "capability_configuration_changed"},
		{codes.Unavailable, 503, "capability_service_unavailable"},
		{codes.DeadlineExceeded, 503, "capability_service_unavailable"},
	}
	for _, test := range tests {
		var applicationError *Error
		err := capabilityRPCError("resolve provider", status.Error(test.code, "sensitive upstream detail"))
		if !errors.As(err, &applicationError) {
			t.Fatalf("%s returned %T, want application error", test.code, err)
		}
		if applicationError.Status != test.wantStatus || applicationError.Code != test.wantCode {
			t.Fatalf("%s mapped to %#v", test.code, applicationError)
		}
		if strings.Contains(applicationError.Message, "sensitive") {
			t.Fatalf("%s leaked upstream detail: %q", test.code, applicationError.Message)
		}
	}
}

func TestAdminRPCErrorMapsOnlyWorkloadIdentityFailuresToBadGateway(t *testing.T) {
	for _, dependencyError := range []error{
		innerruntime.WorkloadAuthenticationError(),
		innerruntime.WorkloadAuthorizationError(),
	} {
		code := status.Code(dependencyError)
		if !innerruntime.IsWorkloadIdentityError(dependencyError) {
			t.Fatalf("test setup returned unmarked %v", code)
		}

		var applicationError *Error
		err := capabilityRPCError("resolve provider", dependencyError)
		if !errors.As(err, &applicationError) {
			t.Fatalf("%s returned %T, want application error", code, err)
		}
		if applicationError.Status != 502 || applicationError.Code != "internal_auth_failed" {
			t.Fatalf("%s mapped to %#v", code, applicationError)
		}
	}
}

func (stub *pluginClientStub) ListAgentPlugins(context.Context, *adminv1.ListAgentPluginsRequest, ...grpc.CallOption) (*adminv1.ListAgentPluginsResponse, error) {
	return &adminv1.ListAgentPluginsResponse{}, nil
}

func (stub *pluginClientStub) GetAgentPluginRuntimeConfiguration(ctx context.Context, _ *adminv1.GetAgentPluginRuntimeConfigurationRequest, _ ...grpc.CallOption) (*adminv1.GetAgentPluginRuntimeConfigurationResponse, error) {
	stub.mu.Lock()
	index := stub.listCalls
	stub.listCalls++
	var response *adminv1.GetAgentPluginRuntimeConfigurationResponse
	if len(stub.configurations) == 0 {
		response = &adminv1.GetAgentPluginRuntimeConfigurationResponse{WorkspaceRevision: 1, CatalogGeneration: 1}
	} else {
		if index >= len(stub.configurations) {
			index = len(stub.configurations) - 1
		}
		response = stub.configurations[index]
	}
	started, release := stub.configurationStarted, stub.configurationRelease
	stub.mu.Unlock()
	if started != nil {
		stub.startOnce.Do(func() { close(started) })
	}
	if release != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
		}
	}
	return response, nil
}

func (stub *pluginClientStub) ResolveAgentPlugins(_ context.Context, request *adminv1.ResolveAgentPluginsRequest, _ ...grpc.CallOption) (*adminv1.ResolveAgentPluginsResponse, error) {
	stub.requests = append(stub.requests, request)
	if index := len(stub.requests) - 1; index < len(stub.resolveErrors) && stub.resolveErrors[index] != nil {
		return nil, stub.resolveErrors[index]
	}
	return stub.response, nil
}

func TestResolvePluginsValidatesBusinessScopeBeforeProjectingRuntimeCapability(t *testing.T) {
	scope := AuthContext{
		UserID: "user-1", TenantID: "tenant-1", WorkspaceID: "workspace-1", WorkspaceRole: "member",
	}
	client := &pluginClientStub{response: &adminv1.ResolveAgentPluginsResponse{
		Snapshot: &adminv1.ResolvedAgentPluginSnapshot{TenantId: "other-tenant", WorkspaceId: scope.WorkspaceID},
	}}
	resolver := &CapabilityResolver{plugins: client}

	_, err := resolver.ResolvePlugins(context.Background(), scope, nil)
	if err == nil || !strings.Contains(err.Error(), "another business scope") {
		t.Fatalf("error = %v, want business scope rejection", err)
	}
	request := client.requests[0]
	if request.GetActor().GetUserId() != scope.UserID || request.GetActor().GetTenantId() != scope.TenantID || request.GetActor().GetWorkspaceId() != scope.WorkspaceID {
		t.Fatalf("Admin actor = %#v", request.GetActor())
	}
	if request.GetWorkspaceRole() != scope.WorkspaceRole {
		t.Fatalf("workspace role = %q", request.GetWorkspaceRole())
	}
}

func TestTurnPluginsUseCachedWorkspaceConfigurationAndHostBindings(t *testing.T) {
	scope := AuthContext{UserID: "user-1", TenantID: "tenant-1", WorkspaceID: "workspace-1", WorkspaceRole: "member"}
	client := &pluginClientStub{
		configurations: []*adminv1.GetAgentPluginRuntimeConfigurationResponse{{
			WorkspaceRevision: 7,
			CatalogGeneration: 9,
			Plugins: []*adminv1.AgentPluginRuntimeConfigurationEntry{
				{PluginId: "knowledge@platform"},
				{PluginId: "canvas@platform", RequiresBindings: true},
			},
		}},
		response: &adminv1.ResolveAgentPluginsResponse{Snapshot: &adminv1.ResolvedAgentPluginSnapshot{
			SchemaVersion: 1, SnapshotId: "snapshot", SnapshotDigest: "sha256:" + strings.Repeat("a", 64),
			TenantId: scope.TenantID, WorkspaceId: scope.WorkspaceID, WorkspaceRevision: 7, CatalogGeneration: 9,
		}},
	}
	resolver := &CapabilityResolver{plugins: client}
	hostBindings := []ConversationPluginSelection{{
		PluginID: "canvas@platform", Bindings: map[string]string{"project_id": "project", "canvas_id": "canvas"},
	}}
	for range 2 {
		if _, err := resolver.resolveTurnPlugins(t.Context(), scope, hostBindings); err != nil {
			t.Fatal(err)
		}
	}
	if client.listCalls != 1 || len(client.requests) != 2 {
		t.Fatalf("config lists = %d, resolves = %d", client.listCalls, len(client.requests))
	}
	for _, request := range client.requests {
		if request.GetExpectedWorkspaceRevision() != 7 || request.GetExpectedCatalogGeneration() != 9 || len(request.GetActivations()) != 2 {
			t.Fatalf("resolve request = %#v", request)
		}
		if request.GetActivations()[0].GetPluginId() != "knowledge@platform" || request.GetActivations()[1].GetBindings()["canvas_id"] != "canvas" {
			t.Fatalf("workspace activations = %#v", request.GetActivations())
		}
	}
}

func TestPluginConfigurationConflictRefreshesOnce(t *testing.T) {
	scope := AuthContext{UserID: "user-1", TenantID: "tenant-1", WorkspaceID: "workspace-1", WorkspaceRole: "member"}
	client := &pluginClientStub{
		configurations: []*adminv1.GetAgentPluginRuntimeConfigurationResponse{
			{WorkspaceRevision: 3, CatalogGeneration: 5, Plugins: []*adminv1.AgentPluginRuntimeConfigurationEntry{{PluginId: "knowledge@platform"}}},
			{WorkspaceRevision: 3, CatalogGeneration: 6, Plugins: []*adminv1.AgentPluginRuntimeConfigurationEntry{{PluginId: "knowledge@platform"}}},
		},
		resolveErrors: []error{status.Error(codes.Aborted, "configuration changed")},
		response: &adminv1.ResolveAgentPluginsResponse{Snapshot: &adminv1.ResolvedAgentPluginSnapshot{
			SchemaVersion: 1, SnapshotId: "snapshot", SnapshotDigest: "sha256:" + strings.Repeat("b", 64),
			TenantId: scope.TenantID, WorkspaceId: scope.WorkspaceID, WorkspaceRevision: 3, CatalogGeneration: 6,
		}},
	}
	resolver := &CapabilityResolver{plugins: client}
	if _, err := resolver.resolveTurnPlugins(t.Context(), scope, nil); err != nil {
		t.Fatal(err)
	}
	if client.listCalls != 2 || len(client.requests) != 2 || client.requests[1].GetExpectedWorkspaceRevision() != 3 || client.requests[1].GetExpectedCatalogGeneration() != 6 {
		t.Fatalf("lists = %d, requests = %#v", client.listCalls, client.requests)
	}
}

func TestPluginConfigurationSecondConflictInvalidatesRefreshedEntry(t *testing.T) {
	scope := AuthContext{UserID: "user-1", TenantID: "tenant-1", WorkspaceID: "workspace-1", WorkspaceRole: "member"}
	client := &pluginClientStub{
		configurations: []*adminv1.GetAgentPluginRuntimeConfigurationResponse{
			{WorkspaceRevision: 3, CatalogGeneration: 5},
			{WorkspaceRevision: 3, CatalogGeneration: 6},
			{WorkspaceRevision: 3, CatalogGeneration: 7},
		},
		resolveErrors: []error{
			status.Error(codes.Aborted, "configuration changed"),
			status.Error(codes.Aborted, "configuration changed again"),
		},
		response: &adminv1.ResolveAgentPluginsResponse{Snapshot: &adminv1.ResolvedAgentPluginSnapshot{
			SchemaVersion: 1, SnapshotId: "snapshot", SnapshotDigest: "sha256:" + strings.Repeat("c", 64),
			TenantId: scope.TenantID, WorkspaceId: scope.WorkspaceID, WorkspaceRevision: 3, CatalogGeneration: 7,
		}},
	}
	resolver := &CapabilityResolver{plugins: client}
	if _, err := resolver.resolveTurnPlugins(t.Context(), scope, nil); err == nil {
		t.Fatal("second configuration conflict unexpectedly succeeded")
	}
	if _, err := resolver.resolveTurnPlugins(t.Context(), scope, nil); err != nil {
		t.Fatalf("request after second conflict reused stale configuration: %v", err)
	}
	if client.listCalls != 3 || len(client.requests) != 3 || client.requests[2].GetExpectedCatalogGeneration() != 7 {
		t.Fatalf("lists = %d, requests = %#v", client.listCalls, client.requests)
	}
}

func TestPluginConfigurationLoadSurvivesFirstWaiterCancellation(t *testing.T) {
	scope := AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "workspace"}
	started, release := make(chan struct{}), make(chan struct{})
	client := &pluginClientStub{configurationStarted: started, configurationRelease: release}
	resolver := &CapabilityResolver{plugins: client, pluginConfigurationLoadTimeout: time.Second}
	ctx, cancel := context.WithCancel(t.Context())
	first := make(chan error, 1)
	go func() {
		_, err := resolver.loadPluginConfiguration(ctx, scope, false)
		first <- err
	}()
	<-started
	cancel()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("first waiter error = %v", err)
	}
	second := make(chan error, 1)
	go func() {
		_, err := resolver.loadPluginConfiguration(t.Context(), scope, false)
		second <- err
	}()
	close(release)
	if err := <-second; err != nil {
		t.Fatalf("healthy waiter inherited cancellation: %v", err)
	}
	client.mu.Lock()
	calls := client.listCalls
	client.mu.Unlock()
	if calls != 1 {
		t.Fatalf("configuration loads = %d, want one shared load", calls)
	}
}

func TestPluginConfigurationCacheExpiresAndEvictsLeastRecentlyUsedWorkspace(t *testing.T) {
	now := time.Unix(100, 0)
	client := &pluginClientStub{}
	resolver := &CapabilityResolver{
		plugins: client, pluginConfigurationClock: func() time.Time { return now },
		pluginConfigurationTTL: time.Minute, pluginConfigurationMaxEntries: 1,
	}
	first := AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "first"}
	second := AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "second"}
	for _, scope := range []AuthContext{first, second, first} {
		if _, err := resolver.loadPluginConfiguration(t.Context(), scope, false); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(2 * time.Minute)
	if _, err := resolver.loadPluginConfiguration(t.Context(), first, false); err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	calls := client.listCalls
	client.mu.Unlock()
	if calls != 4 {
		t.Fatalf("configuration loads = %d, want eviction and expiry reloads", calls)
	}
}

func TestResolvePluginsProjectsTenantNeutralRuntimeCapability(t *testing.T) {
	scope := AuthContext{UserID: "user-1", TenantID: "tenant-1", WorkspaceID: "workspace-1"}
	client := &pluginClientStub{response: &adminv1.ResolveAgentPluginsResponse{
		Snapshot: &adminv1.ResolvedAgentPluginSnapshot{
			SchemaVersion:     1,
			SnapshotId:        "snapshot-1",
			SnapshotDigest:    "sha256:" + strings.Repeat("a", 64),
			TenantId:          scope.TenantID,
			WorkspaceId:       scope.WorkspaceID,
			WorkspaceRevision: 1,
			CatalogGeneration: 1,
		},
	}}
	resolver := &CapabilityResolver{plugins: client}

	capability, err := resolver.ResolvePlugins(context.Background(), scope, nil)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(capability)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{scope.UserID, scope.TenantID, scope.WorkspaceID, "tenantId", "workspaceId", "userId"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("Runtime capability contains upper-host scope %q: %s", forbidden, encoded)
		}
	}
	if capability["snapshotId"] != "snapshot-1" {
		t.Fatalf("snapshot id = %#v", capability["snapshotId"])
	}
}

func TestPluginManifestOmitsOnlyEmptyOptionalLists(t *testing.T) {
	planning := &adminv1.AgentPluginToolPlanning{Summary: "Search knowledge"}
	server := &adminv1.AgentPluginMCPServer{
		Name: "knowledge",
		Tools: []*adminv1.AgentPluginMCPTool{{
			Name: "knowledge_search", InputSchema: &structpb.Struct{},
			Policy: &adminv1.AgentPluginToolPolicy{Effect: "read"}, Planning: planning,
		}},
	}
	manifest := &adminv1.AgentPluginManifest{McpServers: []*adminv1.AgentPluginMCPServer{server}}
	encode := func() string {
		t.Helper()
		value, err := pluginManifestCapability(manifest)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(encoded)
	}
	empty := encode()
	planning.Constraints = []string{"read only"}
	planning.Prerequisites = []string{"choose a document"}
	server.RequiredBindings = []string{"project_id"}
	server.OptionalBindings = []string{"document_id"}
	populated := encode()
	for key, value := range map[string]string{
		"constraints": "read only", "prerequisites": "choose a document",
		"requiredBindings": "project_id", "optionalBindings": "document_id",
	} {
		if strings.Contains(empty, `"`+key+`":`) {
			t.Errorf("empty %s must be omitted: %s", key, empty)
		}
		if !strings.Contains(populated, `"`+key+`":["`+value+`"]`) {
			t.Errorf("missing %s: %s", key, populated)
		}
	}
}
