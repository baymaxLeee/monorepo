package httpapi

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type titleRepositoryStub struct {
	application.Repository
	conversation application.Conversation
	activity     []time.Time
}

func testSessionRouter(repo application.Repository, runtime sessionhost.RuntimeClient, resolver application.TurnCapabilityResolver) *Router {
	host := sessionhost.Host{Runtime: runtime, Capabilities: resolver}
	return &Router{service: application.NewService(repo, host, resolver), host: host}
}
func (stub *titleRepositoryStub) RecordActivity(_ context.Context, _ application.AuthContext, _ string, at time.Time) error {
	stub.activity = append(stub.activity, at)
	return nil
}

func (stub *titleRepositoryStub) Get(context.Context, application.AuthContext, string) (*application.Conversation, error) {
	value := stub.conversation
	return &value, nil
}

type titleRuntimeStub struct {
	response *http.Response
}

func (stub titleRuntimeStub) Do(_ context.Context, request sessionhost.RuntimeRequest) (*http.Response, error) {
	if request.Method == http.MethodGet {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"provider_id":"provider"}`)),
		}, nil
	}
	return stub.response, nil
}

type chunkedReadCloser struct {
	chunks []string
}

func (reader *chunkedReadCloser) Read(target []byte) (int, error) {
	if len(reader.chunks) == 0 {
		return 0, io.EOF
	}
	chunk := reader.chunks[0]
	reader.chunks = reader.chunks[1:]
	return copy(target, chunk), nil
}

func (*chunkedReadCloser) Close() error { return nil }

func TestProxyConversationForwardsTitleSSEUnchanged(t *testing.T) {
	payloadChunks := []string{
		"data: {\"type\":\"text-delta\",\"delta\":\"hello\"}\n\n",
		"data: {\"type\":\"data-conversation-",
		"title\",\"data\":{\"title\":\"迁移遗漏修复\"},\"transient\":true}\r\n\r\n",
		"data: {\"type\":\"data-conversation-title\",\"data\":{\"title\":\"不应重复\"},\"transient\":true}\n\n",
		"data: [DONE]\n\n",
	}
	payload := strings.Join(payloadChunks, "")
	repository := &titleRepositoryStub{conversation: application.Conversation{
		ID: "conversation", State: application.ConversationReady, Operation: application.ConversationCreate, RuntimeSessionID: "session",
		UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		Title: "新对话", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}}
	service := testSessionRouter(repository, titleRuntimeStub{response: &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       &chunkedReadCloser{chunks: append([]string(nil), payloadChunks...)},
	}}, capabilityResolverStub{})

	response, err := service.forwardConversation(
		context.Background(), application.AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "workspace"},
		make(http.Header), http.MethodPost, "conversation", "/stream", "", strings.NewReader(`{}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != payload {
		t.Fatalf("SSE bytes changed: %q", string(got))
	}
}

func TestAdmittedTurnUpdatesConversationRecency(t *testing.T) {
	admitted := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	repository := &titleRepositoryStub{conversation: application.Conversation{ID: "conversation", State: application.ConversationReady, RuntimeSessionID: "session", Title: "Already titled"}}
	upstream := &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}
	upstream.Header.Set("Content-Type", "text/event-stream")
	service := testSessionRouter(repository, titleRuntimeStub{response: upstream}, capabilityResolverStub{})
	post := func() *http.Response {
		t.Helper()
		res, err := service.forwardConversation(t.Context(), application.AuthContext{}, make(http.Header), http.MethodPost, "conversation", "/stream", "", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	upstream.Header.Set("X-Agent-Run-Started-At", admitted.Format(time.RFC3339Nano))
	if got := post().Header.Get("X-Agent-Run-Started-At"); got != "" {
		t.Fatalf("internal admission timestamp forwarded: %q", got)
	}
	post() // Subscription returned for an exact duplicate.
	if len(repository.activity) != 1 || !repository.activity[0].Equal(admitted) {
		t.Fatalf("activity = %v, want one admission at %v", repository.activity, admitted)
	}
}
