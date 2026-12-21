package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type repositoryStub struct {
	application.FeedbackRepository
	conversation application.Conversation
	memories     []application.MemoryDocument
}

type feedbackRepositoryStub struct {
	target application.FeedbackTarget
}

func (stub *feedbackRepositoryStub) ListFeedback(context.Context, application.FeedbackSession) (map[string]string, error) {
	return map[string]string{}, nil
}

func (stub *feedbackRepositoryStub) SaveFeedback(_ context.Context, _ application.FeedbackSession, _ string, _ string, target application.FeedbackTarget) error {
	stub.target = target
	return nil
}

type heartbeatRecorder struct {
	header http.Header
	writes chan string
}

func newHeartbeatRecorder() *heartbeatRecorder {
	return &heartbeatRecorder{header: make(http.Header), writes: make(chan string, 1)}
}

func (recorder *heartbeatRecorder) Header() http.Header { return recorder.header }
func (recorder *heartbeatRecorder) WriteHeader(int)     {}
func (recorder *heartbeatRecorder) Flush()              {}
func (recorder *heartbeatRecorder) Write(value []byte) (int, error) {
	select {
	case recorder.writes <- string(value):
	default:
	}
	return len(value), nil
}

func (r repositoryStub) StepProviderOwner(_ context.Context, sessionID string) (application.AuthContext, error) {
	if sessionID != r.conversation.RuntimeSessionID {
		return application.AuthContext{}, errors.New("unknown session")
	}
	return application.AuthContext{UserID: r.conversation.UserID, TenantID: r.conversation.TenantID, WorkspaceID: r.conversation.WorkspaceID}, nil
}

func (repositoryStub) Ping(context.Context) error { return nil }
func (repositoryStub) Close()                     {}
func (repositoryStub) Reserve(context.Context, application.AuthContext, application.ConversationIntent) (application.Conversation, error) {
	return application.Conversation{}, nil
}

func (repositoryStub) BindRuntimeSession(context.Context, application.AuthContext, string, string) (application.Conversation, error) {
	return application.Conversation{}, nil
}

func (repositoryStub) RecordSagaFailure(context.Context, application.AuthContext, string, application.ConversationState, error) error {
	return nil
}

func (repositoryStub) List(context.Context, application.AuthContext, *application.ConversationCursor, int32) ([]application.ConversationSummary, error) {
	return []application.ConversationSummary{}, nil
}

func (stub repositoryStub) Get(_ context.Context, scope application.AuthContext, id string) (*application.Conversation, error) {
	if id != stub.conversation.ID || scope.UserID != stub.conversation.UserID || scope.TenantID != stub.conversation.TenantID || scope.WorkspaceID != stub.conversation.WorkspaceID {
		return nil, nil
	}
	value := stub.conversation
	return &value, nil
}

func (repositoryStub) RecordActivity(context.Context, application.AuthContext, string, time.Time) error {
	return nil
}

func (repositoryStub) UpdateTitle(context.Context, application.AuthContext, string, string) (*application.Conversation, error) {
	return nil, nil
}

func (stub repositoryStub) ListMemoryDocuments(context.Context, application.AuthContext) ([]application.MemoryDocument, error) {
	return stub.memories, nil
}
func (stub repositoryStub) RecallMemory(context.Context, application.AuthContext) (*sessionhost.MemoryContext, error) {
	m := &sessionhost.MemoryContext{Topics: []string{}}
	for _, doc := range stub.memories {
		if doc.Slot == "personal" {
			m.Personal = &doc.Content
		} else {
			m.Topics = append(m.Topics, doc.Slot)
		}
	}
	return m, nil
}
func (stub repositoryStub) ReadMemoryDocument(_ context.Context, _ application.AuthContext, slot string) (*application.MemoryDocument, error) {
	for _, m := range stub.memories {
		if m.Slot == slot {
			return &m, nil
		}
	}
	return nil, nil
}
func (repositoryStub) WriteMemoryDocument(context.Context, application.AuthContext, application.MemoryDocument) (string, error) {
	return "", nil
}
func (repositoryStub) DeleteMemoryDocument(context.Context, application.AuthContext, string) (bool, error) {
	return true, nil
}

func (repositoryStub) BeginDelete(context.Context, application.AuthContext, string) (*application.Conversation, error) {
	return nil, nil
}

func (repositoryStub) CompleteDelete(context.Context, application.AuthContext, string, string) error {
	return nil
}

type runtimeStub struct {
	response *http.Response
	request  sessionhost.RuntimeRequest
}

func (stub *runtimeStub) Do(_ context.Context, request sessionhost.RuntimeRequest) (*http.Response, error) {
	stub.request = request
	return stub.response, nil
}

type capabilityResolverStub struct{}

func (capabilityResolverStub) ResolveWorkspaceRole(context.Context, application.AuthContext) (string, error) {
	return "member", nil
}

func (capabilityResolverStub) ResolveTurn(context.Context, application.AuthContext, *string, []application.ConversationPluginSelection) (application.TurnCapabilities, error) {
	return application.TurnCapabilities{}, nil
}

func (capabilityResolverStub) ResolveProvider(context.Context, application.AuthContext, *string) (application.RuntimeProviderCapability, error) {
	return application.RuntimeProviderCapability{ID: "provider-1", Model: "model-1"}, nil
}

func (capabilityResolverStub) ResolvePlugins(context.Context, application.AuthContext, []application.ConversationPluginSelection) (map[string]any, error) {
	return map[string]any{"snapshotId": "snapshot-1", "plugins": []any{}}, nil
}

func newTestHandler(repository application.Repository, runtime sessionhost.RuntimeClient) http.Handler {
	host := sessionhost.Host{Runtime: runtime, Capabilities: capabilityResolverStub{}}
	return New(application.NewService(repository, host, host.Capabilities), host, "runtime-test")
}

func testRouter(runtimeResponse *http.Response) (http.Handler, *runtimeStub) {
	conversation := application.Conversation{
		ID: "chat-conversation", State: application.ConversationReady, Operation: application.ConversationCreate,
		RuntimeSessionID: "runtime-session", UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	runtime := &runtimeStub{response: runtimeResponse}
	handler := newTestHandler(repositoryStub{conversation: conversation}, runtime)
	for index := 0; index < 100; index++ {
		request := httptest.NewRequest(http.MethodGet, "/readyz", nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code == http.StatusOK {
			break
		}
		time.Sleep(time.Millisecond)
	}
	return handler, runtime
}

func scopedRequest(method, target string, body io.Reader) *http.Request {
	request := httptest.NewRequest(method, target, body)
	request.Header.Set("X-Auth-User-ID", "user")
	request.Header.Set("X-Auth-Tenant-ID", "tenant")
	request.Header.Set("X-Auth-Workspace-ID", "workspace")
	request.Header.Set("Content-Type", "application/json")
	return request
}

func TestMissingGatewayScopeIsRejected(t *testing.T) {
	handler, _ := testRouter(&http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/conversations", nil))
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401; body=%s", response.Code, response.Body.String())
	}
}

func TestLocalFeedbackIsNotRouted(t *testing.T) {
	feedback := &feedbackRepositoryStub{}
	handler := newTestHandler(repositoryStub{FeedbackRepository: feedback}, &runtimeStub{})
	for index := 0; index < 100; index++ {
		ready := httptest.NewRecorder()
		handler.ServeHTTP(ready, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		if ready.Code == http.StatusOK {
			break
		}
		time.Sleep(time.Millisecond)
	}
	model := strings.Repeat("m", 200)
	body := strings.NewReader(`{"message_id":"assistant","rating":"up","local_target":{"turn_id":"turn","provider_id":"provider","model":"` + model + `"}}`)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, scopedRequest(http.MethodPut, "/feedback/local/session", body))
	if response.Code != http.StatusNotFound || feedback.target.Model != nil {
		t.Fatal("unexpected local rating")
	}
}

func TestProductMemoryIsOwnedByChatAndScopedBeforeRuntimeProjection(t *testing.T) {
	conversation := application.Conversation{
		ID: "chat-conversation", State: application.ConversationReady, Operation: application.ConversationCreate,
		RuntimeSessionID: "runtime-session", UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	repository := repositoryStub{conversation: conversation, memories: []application.MemoryDocument{{
		Version: "memory", Slot: "personal", Content: "Prefer concise answers.",
	}}}
	handler := newTestHandler(repository, &runtimeStub{})
	for index := 0; index < 100; index++ {
		ready := httptest.NewRecorder()
		handler.ServeHTTP(ready, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		if ready.Code == http.StatusOK {
			break
		}
		time.Sleep(time.Millisecond)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, scopedRequest(http.MethodGet, "/memories", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	var body struct {
		Memories []application.MemoryDocument `json:"memories"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Memories) != 1 || body.Memories[0].Version != "memory" {
		t.Fatalf("memories = %#v", body.Memories)
	}
}

func TestConversationProxyPreservesSSEBytesAndMapsRuntimePath(t *testing.T) {
	payload := "data: {\"type\":\"text-delta\",\"delta\":\"runtime-session\"}\n\n"
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}, "X-Runtime-Stream": []string{"yes"}},
		Body:       io.NopCloser(strings.NewReader(payload)),
	})
	request := scopedRequest(http.MethodGet, "/conversations/chat-conversation/stream", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Body.String() != payload {
		t.Fatalf("response = %d %q", response.Code, response.Body.String())
	}
	if response.Header().Get("X-Runtime-Stream") != "yes" {
		t.Fatalf("runtime header = %q", response.Header().Get("X-Runtime-Stream"))
	}
	if runtime.request.Path != "/v1/sessions/runtime-session/stream" {
		t.Fatalf("runtime path = %q", runtime.request.Path)
	}
}

func TestInteractionResponseUsesMappedSessionAndAuthenticatedResponder(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusAccepted,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"outcome":"accepted","response_id":"response","revision":4}`)),
	})
	request := scopedRequest(
		http.MethodPost,
		"/conversations/chat-conversation/interactions/interaction-1/responses",
		strings.NewReader(`{"source_session_id":"runtime-child-session","subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow","data":{"source":"client"}}}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if response.Code != http.StatusAccepted {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != http.MethodPost || runtime.request.Path != "/v1/sessions/runtime-session/interactions/interaction-1/responses" {
		t.Fatalf("Runtime request = %s %s", runtime.request.Method, runtime.request.Path)
	}
	if runtime.request.AuthenticatedUserID != "user" {
		t.Fatalf("authenticated responder = %q", runtime.request.AuthenticatedUserID)
	}
	body, err := io.ReadAll(runtime.request.Body)
	if err != nil {
		t.Fatal(err)
	}
	var got, want any
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"source_session_id":"runtime-child-session","subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow","data":{"source":"client"}}}`), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Runtime response command = %#v, want %#v", got, want)
	}
}

func TestInteractionResponseRejectsClientOwnedExecutionFields(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
	request := scopedRequest(
		http.MethodPost,
		"/conversations/chat-conversation/interactions/interaction-1/responses",
		strings.NewReader(`{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow"},"assistant_message":{"id":"forged"}}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if response.Code != http.StatusBadRequest {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != "" {
		t.Fatalf("invalid Interaction response reached Runtime: %s %s", runtime.request.Method, runtime.request.Path)
	}
}

func TestInteractionResponseRejectsInvalidStructuredInput(t *testing.T) {
	tests := map[string]string{
		"unknown top-level field":   `{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key","assistant_message":{}}`,
		"unknown value field":       `{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key","value":{"optionId":"allow","output":"forged"}}`,
		"missing source session":    `{"subject_revision":3,"idempotency_key":"key"}`,
		"empty source session":      `{"source_session_id":"","subject_revision":3,"idempotency_key":"key"}`,
		"missing revision":          `{"source_session_id":"runtime-session","idempotency_key":"key"}`,
		"negative revision":         `{"source_session_id":"runtime-session","subject_revision":-1,"idempotency_key":"key"}`,
		"fractional revision":       `{"source_session_id":"runtime-session","subject_revision":1.5,"idempotency_key":"key"}`,
		"empty idempotency key":     `{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":""}`,
		"oversized idempotency key": `{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"` + strings.Repeat("k", 257) + `"}`,
		"empty option id":           `{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key","value":{"optionId":""}}`,
	}
	for name, body := range tests {
		t.Run(name, func(t *testing.T) {
			handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, scopedRequest(
				http.MethodPost,
				"/conversations/chat-conversation/interactions/interaction-1/responses",
				strings.NewReader(body),
			))
			if response.Code != http.StatusBadRequest {
				t.Fatalf("response = %d %s", response.Code, response.Body.String())
			}
			if runtime.request.Method != "" {
				t.Fatalf("invalid Interaction response reached Runtime: %s %s", runtime.request.Method, runtime.request.Path)
			}
		})
	}
}

func TestInteractionResponseRejectsGenericProxyPathVariants(t *testing.T) {
	for name, target := range map[string]string{
		"encoded slash in interaction id": "/conversations/chat-conversation/interactions/interaction%2Fextra/responses",
		"extra interaction id segment":    "/conversations/chat-conversation/interactions/interaction/extra/responses",
		"empty interaction id":            "/conversations/chat-conversation/interactions//responses",
		"trailing slash":                  "/conversations/chat-conversation/interactions/interaction/responses/",
	} {
		t.Run(name, func(t *testing.T) {
			handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, scopedRequest(
				http.MethodPost,
				target,
				strings.NewReader(`{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key"}`),
			))
			if response.Code != http.StatusBadRequest {
				t.Fatalf("response = %d %s", response.Code, response.Body.String())
			}
			if runtime.request.Method != "" {
				t.Fatalf("Interaction response path bypass reached Runtime: %s %s", runtime.request.Method, runtime.request.Path)
			}
		})
	}
}

func TestInteractionResponseEscapesOpaqueInteractionID(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, scopedRequest(
		http.MethodPost,
		"/conversations/chat-conversation/interactions/interaction%3Fopaque/responses",
		strings.NewReader(`{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key"}`),
	))
	if response.Code != http.StatusAccepted {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "/v1/sessions/runtime-session/interactions/interaction%3Fopaque/responses" {
		t.Fatalf("Runtime request path = %q", runtime.request.Path)
	}
}

func TestInteractionResponseRequiresOwnedConversationBeforeRuntime(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
	request := scopedRequest(
		http.MethodPost,
		"/conversations/chat-conversation/interactions/interaction-1/responses",
		strings.NewReader(`{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key"}`),
	)
	request.Header.Set("X-Auth-User-ID", "other-user")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNotFound {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != "" {
		t.Fatalf("unowned conversation probed Runtime: %s %s", runtime.request.Method, runtime.request.Path)
	}
}

func TestInteractionResponsePreservesRuntimeStatusAndBody(t *testing.T) {
	for _, status := range []int{
		http.StatusAccepted,
		http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusNotFound,
		http.StatusConflict,
	} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			body := `{"outcome":"runtime","response_id":"runtime-session","revision":4}`
			handler, _ := testRouter(&http.Response{
				StatusCode: status,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
			})
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, scopedRequest(
				http.MethodPost,
				"/conversations/chat-conversation/interactions/interaction-1/responses",
				strings.NewReader(`{"source_session_id":"runtime-session","subject_revision":3,"idempotency_key":"key"}`),
			))
			if response.Code != status {
				t.Fatalf("status = %d, want %d", response.Code, status)
			}
			if response.Body.String() != body {
				t.Fatalf("body = %s, want exact Runtime body %s", response.Body.String(), body)
			}
		})
	}
}

func TestConversationSettingsResolveAuthoritativeModelBeforeRuntimeProjection(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{}`)),
	})
	request := scopedRequest(
		http.MethodPatch,
		"/conversations/chat-conversation/model",
		strings.NewReader(`{"provider_id":"browser-selection","reasoning_effort":"high"}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "/v1/sessions/runtime-session/model" {
		t.Fatalf("runtime path = %q", runtime.request.Path)
	}
	var projected map[string]any
	if err := json.NewDecoder(runtime.request.Body).Decode(&projected); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"provider_id": "provider-1", "model": "model-1", "reasoning_effort": "high",
	}
	if !reflect.DeepEqual(projected, want) {
		t.Fatalf("projected settings = %#v, want %#v", projected, want)
	}
}

func TestRunInputProjectsOnlyFilesOwnedByTheConversation(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader("{}"))})
	submit := func(url string) int {
		body, err := json.Marshal(map[string]any{"expected_run_id": "run", "client_message_id": "client-id", "mode": "follow-up", "parts": []any{
			map[string]any{"type": "text", "text": "review"},
			map[string]any{"type": "file", "url": url, "mediaType": "text/plain"},
		}})
		if err != nil {
			t.Fatal(err)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, scopedRequest(http.MethodPost, "/conversations/chat-conversation/agents/runs/run/inputs", bytes.NewReader(body)))
		return response.Code
	}
	if code := submit("/api/chat-server/conversations/other/files/upload/content"); code != http.StatusBadRequest || runtime.request.Path != "" {
		t.Fatalf("cross-conversation input = %d, forwarded = %q", code, runtime.request.Path)
	}
	if code := submit("/api/chat-server/conversations/chat-conversation/files/upload/content"); code != http.StatusAccepted {
		t.Fatalf("input = %d", code)
	}
	var forwarded struct {
		Parts []map[string]string `json:"parts"`
	}
	if err := json.NewDecoder(runtime.request.Body).Decode(&forwarded); err != nil {
		t.Fatal(err)
	}
	if len(forwarded.Parts) != 2 || forwarded.Parts[0]["text"] != "review" || forwarded.Parts[1]["url"] != "/api/chat-server/sessions/runtime-session/files/upload/content" {
		t.Fatalf("forwarded input = %#v", forwarded)
	}
}

func TestStreamingProxyWritesProtocolHeartbeatWhileUpstreamIsSilent(t *testing.T) {
	for _, tc := range []struct {
		mediaType string
		want      string
	}{
		{"text/event-stream", ": ping\n\n"},
	} {
		t.Run(tc.mediaType, func(t *testing.T) {
			response := newHeartbeatRecorder()
			body, bodyWriter := io.Pipe()
			done := make(chan struct{})
			go func() {
				sessionhost.CopyStreaming(response, body, tc.mediaType, time.Millisecond)
				close(done)
			}()
			select {
			case got := <-response.writes:
				if got != tc.want {
					t.Fatalf("stream heartbeat = %q, want %q", got, tc.want)
				}
			case <-time.After(time.Second):
				t.Fatal("stream heartbeat was not written")
			}
			if err := bodyWriter.Close(); err != nil {
				t.Fatal(err)
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("stream copier did not stop after upstream close")
			}
		})
	}
}

func TestStreamingProxyPreservesFragmentedRecords(t *testing.T) {
	for _, tc := range []struct{ media, prefix, suffix string }{
		{"application/x-ndjson", `{"type":"te`, "xt-end\"}\n"},
		{"text/event-stream", `data: {"type":"te`, "xt-end\"}\r\n\r\n"},
	} {
		t.Run(tc.media, func(t *testing.T) {
			response := newHeartbeatRecorder()
			body, upstream := io.Pipe()
			defer body.Close()
			defer upstream.Close()
			const interval = 15 * time.Millisecond
			go sessionhost.CopyStreaming(response, body, tc.media, interval)
			if _, err := io.WriteString(upstream, tc.prefix); err != nil {
				t.Fatal(err)
			}
			if got := <-response.writes; got != tc.prefix {
				t.Fatalf("first fragment = %q", got)
			}
			select {
			case extra := <-response.writes:
				t.Fatalf("injected %q into unfinished record", extra)
			case <-time.After(3 * interval):
			}
			if _, err := io.WriteString(upstream, tc.suffix); err != nil {
				t.Fatal(err)
			}
			if got := <-response.writes; got != tc.suffix {
				t.Fatalf("second fragment = %q", got)
			}
			if tc.media == "text/event-stream" {
				select {
				case got := <-response.writes:
					if got != ": ping\n\n" {
						t.Fatalf("unexpected heartbeat %q", got)
					}
				case <-time.After(time.Second):
					t.Fatal("heartbeat did not resume between events")
				}
			}
		})
	}
}

func TestActiveTurnConflictStatusHeadersAndBodyArePreserved(t *testing.T) {
	handler, _ := testRouter(&http.Response{
		StatusCode: http.StatusConflict,
		Header:     http.Header{"Content-Type": []string{"application/json"}, "Retry-After": []string{"2"}},
		Body:       io.NopCloser(strings.NewReader(`{"code":"active_run_exists","message":"this session already has an active run","details":{"run_id":"turn"}}`)),
	})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, scopedRequest(http.MethodGet, "/conversations/chat-conversation/context", nil))
	if response.Code != http.StatusConflict || response.Header().Get("Retry-After") != "2" {
		t.Fatalf("response = %d retry=%q", response.Code, response.Header().Get("Retry-After"))
	}
	var problem struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Details struct {
			RunID string `json:"run_id"`
		} `json:"details"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode body %q: %v", response.Body.String(), err)
	}
	if problem.Code != "active_run_exists" || problem.Message != "this session already has an active run" || problem.Details.RunID != "turn" {
		t.Fatalf("problem = %#v", problem)
	}
}

func TestCreateInputRejectsClientPluginSelection(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/conversations", strings.NewReader(`{
		"request_id":"request-1234",
		"plugin_selections":[{"plugin_id":"canvas@platform","bindings":{"project_id":"forged"}}]
	}`))
	request.Header.Set("Content-Type", "application/json")
	if _, err := decodeCreateInput(request); err == nil {
		t.Fatal("plugin selection was accepted from the public conversation request")
	}
}

func TestChatHasNoLocalExecutionRoutes(t *testing.T) {
	handler, _ := testRouter(nil)
	for _, path := range []string{"config", "stream", "media", "web-search", "plugins/resolve"} {
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, scopedRequest(http.MethodPost, "/local-inference/"+path, nil))
		if rr.Code != http.StatusNotFound {
			t.Fatalf("%s: %d", path, rr.Code)
		}
	}
}

func TestStepProviderRequiresRuntimeIdentityAndMappedSession(t *testing.T) {
	handler, _ := testRouter(nil)
	for _, tc := range []struct {
		caller, token, session string
		status                 int
	}{
		{"chat", "runtime-test", "runtime-session", 401}, {"runtime", "invalid", "runtime-session", 401}, {"runtime", "runtime-test", "unknown", 500}, {"runtime", "runtime-test", "runtime-session", 200},
	} {
		request := httptest.NewRequest(http.MethodPost, "/internal/sessions/"+tc.session+"/providers/provider-1", nil)
		request.Header.Set("X-Caller-Service", tc.caller)
		request.Header.Set("X-Internal-Token", tc.token)
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		if result.Code != tc.status {
			t.Fatalf("%s/%s: got %d, want %d", tc.caller, tc.session, result.Code, tc.status)
		}
		if result.Code == 200 && (result.Header().Get("Cache-Control") != "no-store" || !strings.Contains(result.Body.String(), "provider-1")) {
			t.Fatal("expected uncached provider capability")
		}
	}
}

func TestTurnCapabilityRenewalRequiresRuntimeIdentityAndMappedSession(t *testing.T) {
	handler, _ := testRouter(nil)
	body := `{"provider_id":"provider-1"}`
	for _, tc := range []struct {
		caller, token, session string
		status                 int
	}{
		{"chat", "runtime-test", "runtime-session", 401},
		{"runtime", "invalid", "runtime-session", 401},
		{"runtime", "runtime-test", "unknown", 500},
		{"runtime", "runtime-test", "runtime-session", 200},
	} {
		request := httptest.NewRequest(http.MethodPost, "/internal/sessions/"+tc.session+"/capabilities", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Caller-Service", tc.caller)
		request.Header.Set("X-Internal-Token", tc.token)
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		if result.Code != tc.status {
			t.Fatalf("%s/%s: got %d, want %d", tc.caller, tc.session, result.Code, tc.status)
		}
		if result.Code == http.StatusOK && result.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("expected uncached Turn capabilities")
		}
	}
}

func TestReadConversationHistoryPage(t *testing.T) {
	handler, upstream := testRouter(&http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"messages":[{"id":"older","session_id":"runtime-session"}],"branches":[],"history_cursor":null}`))})
	route := "/conversations/chat-conversation/history?cursor=older"
	wrongScope := scopedRequest(http.MethodGet, route, nil)
	wrongScope.Header.Set("X-Auth-Workspace-ID", "elsewhere")
	denied := httptest.NewRecorder()
	handler.ServeHTTP(denied, wrongScope)
	if denied.Code != 404 || upstream.request.Path != "" {
		t.Fatalf("foreign scope status %d, upstream %q", denied.Code, upstream.request.Path)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, scopedRequest(http.MethodGet, route, nil))
	if response.Code != 200 || upstream.request.Path != "/v1/sessions/runtime-session/history?cursor=older" || !strings.Contains(response.Body.String(), `"conversation_id":"chat-conversation"`) {
		t.Fatalf("history status %d, upstream %q, page %s", response.Code, upstream.request.Path, response.Body.String())
	}
	invalid := httptest.NewRecorder()
	handler.ServeHTTP(invalid, scopedRequest(http.MethodGet, "/conversations?cursor=broken", nil))
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("invalid list cursor status %d", invalid.Code)
	}
}

type recoveryResolver struct {
	capabilityResolverStub
	role  string
	calls int
}

func (r *recoveryResolver) ResolveWorkspaceRole(_ context.Context, scope application.AuthContext) (string, error) {
	if scope != (application.AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "workspace"}) {
		return "", errors.New("wrong session owner")
	}
	if r.role == "" {
		return "", &sessionhost.Error{Status: 403, Code: "capability_forbidden"}
	}
	return r.role, nil
}

func (r *recoveryResolver) ResolveTurn(_ context.Context, scope application.AuthContext, _ *string, _ []application.ConversationPluginSelection) (application.TurnCapabilities, error) {
	r.calls++
	if scope.WorkspaceRole == "" || scope.WorkspaceRole != r.role {
		return application.TurnCapabilities{}, errors.New("workspace role is required")
	}
	return application.TurnCapabilities{}, nil
}

func TestParkedTurnRenewsOwnerRoleAndContext(t *testing.T) {
	repo := repositoryStub{conversation: application.Conversation{RuntimeSessionID: "session", UserID: "user", TenantID: "tenant", WorkspaceID: "workspace"}, memories: []application.MemoryDocument{{Slot: "release checks", Content: "never inline this private note"}, {Slot: "personal", Content: "fact"}}}
	resolver := &recoveryResolver{}
	host := sessionhost.Host{Capabilities: resolver}
	handler := New(application.NewService(repo, host, resolver), host, "runtime-test")
	for _, role := range []string{"workspace_admin", "member", ""} {
		resolver.role = role
		req := httptest.NewRequest(http.MethodPost, "/internal/sessions/session/capabilities", strings.NewReader(`{"provider_id":"provider"}`))
		req.Header.Set("X-Caller-Service", "runtime")
		req.Header.Set("X-Internal-Token", "runtime-test")
		req.Header.Set("X-Auth-Workspace-Role", "workspace_admin")
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if role == "" {
			if out.Code != 403 || resolver.calls != 2 {
				t.Fatalf("revoked membership: status=%d resolutions=%d", out.Code, resolver.calls)
			}
			continue
		}
		var result application.TurnCapabilities
		if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &result) != nil || result.Memory == nil || result.Memory.Personal == nil || *result.Memory.Personal != "fact" || len(result.Memory.Topics) != 1 || result.Memory.Topics[0] != "release checks" || strings.Contains(out.Body.String(), "never inline") {
			t.Fatalf("role %q: %d %s", role, out.Code, out.Body)
		}
	}
}
