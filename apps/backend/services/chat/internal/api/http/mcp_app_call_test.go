package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type appCallResolver struct {
	capabilityResolverStub
	selected []application.ConversationPluginSelection
	revoked  bool
}

func (r *appCallResolver) ResolvePlugins(_ context.Context, scope application.AuthContext, selections []application.ConversationPluginSelection) (map[string]any, error) {
	if scope.UserID != "user" || scope.WorkspaceID != "workspace" {
		return nil, errors.New("wrong scope")
	}
	r.selected = selections
	if r.revoked {
		return nil, errors.New("revoked")
	}
	return map[string]any{"snapshotId": "current"}, nil
}

type appCallRuntime struct {
	body  map[string]any
	calls int
}

func (r *appCallRuntime) Do(_ context.Context, request sessionhost.RuntimeRequest) (*http.Response, error) {
	r.calls++
	if err := json.NewDecoder(request.Body).Decode(&r.body); err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"structuredContent":{"session_id":"upstream-field"}}`))}, nil
}

func TestMCPAppCallUsesCurrentProductScopeAndPreservesNativeResult(t *testing.T) {
	repo := &titleRepositoryStub{conversation: application.Conversation{ID: "conversation", RuntimeSessionID: "session", State: application.ConversationReady}}
	resolver := &appCallResolver{}
	runtime := &appCallRuntime{}
	service := testSessionRouter(repo, runtime, resolver)
	call := func(body string) (*http.Response, error) {
		return service.forwardConversation(t.Context(), application.AuthContext{UserID: "user", WorkspaceID: "workspace"}, http.Header{}, http.MethodPost, "conversation", "/mcp-apps/call", "", strings.NewReader(body))
	}
	input := `{"plugin_id":"docs@market","tool_call_id":"c","name":"search","arguments":{}}`
	response, err := call(input)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(response.Body)
	response.Body.Close()
	plugins, _ := runtime.body["plugins"].(map[string]any)
	if !strings.Contains(string(data), "session_id") || len(resolver.selected) != 1 || resolver.selected[0].PluginID != "docs@market" || plugins["snapshotId"] != "current" {
		t.Fatal("incorrect capability or result projection")
	}
	resolver.revoked = true
	for _, body := range []string{input, strings.Replace(input, "docs@market", "unknown@market", 1), strings.Replace(input, `"arguments":{}`, `"arguments":{},"plugins":{}`, 1)} {
		if _, err = call(body); err == nil {
			t.Fatal("unauthorized request accepted")
		}
	}
	if runtime.calls != 1 {
		t.Fatal("unauthorized request reached Runtime")
	}
}

func TestGenericConversationProxyRejectsInteractionResponseBypass(t *testing.T) {
	product := application.Conversation{
		ID: "conversation", State: application.ConversationReady, RuntimeSessionID: "runtime-session",
		UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
	}
	repository := &titleRepositoryStub{conversation: product}
	_, err := testSessionRouter(repository, nil, nil).forwardConversation(context.Background(), application.AuthContext{}, make(http.Header), http.MethodPost, product.ID, "/interactions/interaction/responses", "", strings.NewReader("{}"))
	var applicationError *application.Error
	if !errors.As(err, &applicationError) || applicationError.Code != "bad_request" {
		t.Fatalf("interaction bypass: %v", err)
	}
}
