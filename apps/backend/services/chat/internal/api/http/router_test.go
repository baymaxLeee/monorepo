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
)

type repositoryStub struct {
	application.FeedbackRepository
	conversation application.Conversation
	memories     []application.UserMemory
}

type feedbackRepositoryStub struct {
	target application.FeedbackTarget
}

func (stub *feedbackRepositoryStub) ListFeedback(context.Context, application.FeedbackThread) (map[string]string, error) {
	return map[string]string{}, nil
}

func (stub *feedbackRepositoryStub) SaveFeedback(_ context.Context, _ application.FeedbackThread, _ string, _ string, target application.FeedbackTarget) error {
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
	if sessionID != r.conversation.RuntimeThreadID {
		return application.AuthContext{}, errors.New("unknown session")
	}
	return application.AuthContext{UserID: r.conversation.UserID, TenantID: r.conversation.TenantID, WorkspaceID: r.conversation.WorkspaceID}, nil
}
func (repositoryStub) Ping(context.Context) error { return nil }
func (repositoryStub) Close()                     {}
func (repositoryStub) Reserve(context.Context, application.AuthContext, application.ConversationIntent) (application.Conversation, error) {
	return application.Conversation{}, nil
}
func (repositoryStub) BindRuntimeThread(context.Context, application.AuthContext, string, string) (application.Conversation, error) {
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
func (repositoryStub) UpdateTitleIfDefault(context.Context, application.AuthContext, string, string) (*application.Conversation, error) {
	return nil, nil
}
func (stub repositoryStub) ListActiveMemories(context.Context, application.AuthContext) ([]application.UserMemory, error) {
	return stub.memories, nil
}
func (repositoryStub) ListMemoryCandidates(context.Context, application.AuthContext) ([]application.MemoryCandidate, error) {
	return []application.MemoryCandidate{}, nil
}
func (repositoryStub) ApproveMemoryCandidate(context.Context, application.AuthContext, string) (*application.UserMemory, error) {
	return nil, nil
}
func (repositoryStub) RejectMemoryCandidate(context.Context, application.AuthContext, string) (bool, error) {
	return false, nil
}
func (repositoryStub) UpdateMemoryCandidate(context.Context, application.AuthContext, string, *application.MemoryCategory, *string) (*application.MemoryCandidate, error) {
	return nil, nil
}
func (repositoryStub) DeleteMemory(context.Context, application.AuthContext, string) (bool, error) {
	return false, nil
}
func (repositoryStub) BeginDelete(context.Context, application.AuthContext, string) (*application.Conversation, error) {
	return nil, nil
}
func (repositoryStub) CompleteDelete(context.Context, application.AuthContext, string, string) error {
	return nil
}

type runtimeStub struct {
	response *http.Response
	request  application.RuntimeRequest
}

func (stub *runtimeStub) Do(_ context.Context, request application.RuntimeRequest) (*http.Response, error) {
	stub.request = request
	return stub.response, nil
}

type capabilityResolverStub struct{}

func (capabilityResolverStub) ResolveTurn(context.Context, application.AuthContext, *string, []application.ConversationPluginSelection) (application.TurnCapabilities, error) {
	return application.TurnCapabilities{}, nil
}

func (capabilityResolverStub) ResolveProvider(context.Context, application.AuthContext, *string) (application.RuntimeProviderCapability, error) {
	return application.RuntimeProviderCapability{ID: "provider-1", Model: "model-1"}, nil
}

func (capabilityResolverStub) ResolveMedia(context.Context, application.AuthContext) (application.RuntimeMediaCapabilities, error) {
	return application.RuntimeMediaCapabilities{Providers: []application.RuntimeMediaProviderCapability{}}, nil
}

func (capabilityResolverStub) ResolvePlugins(context.Context, application.AuthContext, []application.ConversationPluginSelection) (map[string]any, error) {
	return map[string]any{"snapshotId": "snapshot-1", "plugins": []any{}}, nil
}

func testRouter(runtimeResponse *http.Response) (http.Handler, *runtimeStub) {
	conversation := application.Conversation{
		ID: "chat-conversation", State: application.ConversationReady, Operation: application.ConversationCreate,
		RuntimeThreadID: "runtime-thread", UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	runtime := &runtimeStub{response: runtimeResponse}
	handler := New(application.NewService(repositoryStub{conversation: conversation}, runtime, capabilityResolverStub{}), "runtime-test")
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

func TestLocalFeedbackAcceptsAdminModelIdentifierLimit(t *testing.T) {
	feedback := &feedbackRepositoryStub{}
	handler := New(application.NewService(repositoryStub{FeedbackRepository: feedback}, &runtimeStub{}, capabilityResolverStub{}), "runtime-test")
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
	handler.ServeHTTP(response, scopedRequest(http.MethodPut, "/feedback/local/thread", body))
	if response.Code != http.StatusNoContent {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if feedback.target.Model == nil || *feedback.target.Model != model {
		t.Fatalf("saved model = %v, want 200-character identifier", feedback.target.Model)
	}
}

func TestProductMemoryIsOwnedByChatAndScopedBeforeRuntimeProjection(t *testing.T) {
	conversation := application.Conversation{
		ID: "chat-conversation", State: application.ConversationReady, Operation: application.ConversationCreate,
		RuntimeThreadID: "runtime-thread", UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	repository := repositoryStub{conversation: conversation, memories: []application.UserMemory{{
		ID: "memory", Category: application.MemoryPreference, Content: "Prefer concise answers.", Confidence: 100,
	}}}
	handler := New(application.NewService(repository, &runtimeStub{}, capabilityResolverStub{}), "runtime-test")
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
		Memories []application.UserMemory `json:"memories"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Memories) != 1 || body.Memories[0].ID != "memory" {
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
	if runtime.request.Path != "/v1/sessions/runtime-thread/stream" {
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
		strings.NewReader(`{"subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow","data":{"source":"client"}}}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if response.Code != http.StatusAccepted {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != http.MethodPost || runtime.request.Path != "/v1/sessions/runtime-thread/interactions/interaction-1/responses" {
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
	if err := json.Unmarshal([]byte(`{"subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow","data":{"source":"client"}}}`), &want); err != nil {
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
		strings.NewReader(`{"subject_revision":3,"idempotency_key":"response-key","value":{"optionId":"allow"},"assistant_message":{"id":"forged"}}`),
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
		"unknown top-level field":   `{"subject_revision":3,"idempotency_key":"key","assistant_message":{}}`,
		"unknown value field":       `{"subject_revision":3,"idempotency_key":"key","value":{"optionId":"allow","output":"forged"}}`,
		"missing revision":          `{"idempotency_key":"key"}`,
		"negative revision":         `{"subject_revision":-1,"idempotency_key":"key"}`,
		"fractional revision":       `{"subject_revision":1.5,"idempotency_key":"key"}`,
		"empty idempotency key":     `{"subject_revision":3,"idempotency_key":""}`,
		"oversized idempotency key": `{"subject_revision":3,"idempotency_key":"` + strings.Repeat("k", 257) + `"}`,
		"empty option id":           `{"subject_revision":3,"idempotency_key":"key","value":{"optionId":""}}`,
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
				strings.NewReader(`{"subject_revision":3,"idempotency_key":"key"}`),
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
		strings.NewReader(`{"subject_revision":3,"idempotency_key":"key"}`),
	))
	if response.Code != http.StatusAccepted {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "/v1/sessions/runtime-thread/interactions/interaction%3Fopaque/responses" {
		t.Fatalf("Runtime request path = %q", runtime.request.Path)
	}
}

func TestInteractionResponseRequiresOwnedConversationBeforeRuntime(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusAccepted, Header: make(http.Header), Body: http.NoBody})
	request := scopedRequest(
		http.MethodPost,
		"/conversations/chat-conversation/interactions/interaction-1/responses",
		strings.NewReader(`{"subject_revision":3,"idempotency_key":"key"}`),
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
			body := `{"outcome":"runtime","response_id":"runtime-thread","revision":4}`
			handler, _ := testRouter(&http.Response{
				StatusCode: status,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
			})
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, scopedRequest(
				http.MethodPost,
				"/conversations/chat-conversation/interactions/interaction-1/responses",
				strings.NewReader(`{"subject_revision":3,"idempotency_key":"key"}`),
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

func TestActiveTurnSettingsResolveAuthoritativeModelBeforeRuntimeProjection(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"status":"applied","settings_revision":"2"}`)),
	})
	request := scopedRequest(
		http.MethodPatch,
		"/conversations/chat-conversation/turns/turn/settings",
		strings.NewReader(`{"attempt_epoch":"1","provider_id":"browser-selection","reasoning_effort":"high"}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "/v1/sessions/runtime-thread/turns/turn/settings" {
		t.Fatalf("runtime path = %q", runtime.request.Path)
	}
	var projected map[string]any
	if err := json.NewDecoder(runtime.request.Body).Decode(&projected); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"attempt_epoch": "1", "provider_id": "provider-1", "model": "model-1", "reasoning_effort": "high",
	}
	if !reflect.DeepEqual(projected, want) {
		t.Fatalf("projected settings = %#v, want %#v", projected, want)
	}
}

func TestActiveTurnSettingsRejectBrowserModelOverride(t *testing.T) {
	handler, runtime := testRouter(&http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody})
	request := scopedRequest(
		http.MethodPatch,
		"/conversations/chat-conversation/turns/turn/settings",
		strings.NewReader(`{"attempt_epoch":"1","provider_id":"provider-1","model":"forged"}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "" {
		t.Fatalf("forged model reached Runtime at %q", runtime.request.Path)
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
	if len(forwarded.Parts) != 2 || forwarded.Parts[0]["text"] != "review" || forwarded.Parts[1]["url"] != "/api/chat-server/sessions/runtime-thread/files/upload/content" {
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
				copyStreaming(response, body, tc.mediaType, time.Millisecond)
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
			go copyStreaming(response, body, tc.media, interval)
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

func TestLocalInferenceDeliversFirstRecordBeforeStreamEnds(t *testing.T) {
	reader, upstream := io.Pipe()
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/x-ndjson; charset=utf-8"}},
		Body:       reader,
	})
	server := httptest.NewServer(handler)
	defer server.Close()
	defer upstream.Close()
	const first = "{\"type\":\"text-start\",\"id\":\"answer\"}\n"
	go func() { _, _ = io.WriteString(upstream, first) }()
	req, err := http.NewRequest(http.MethodPost, server.URL+"/local-inference/stream", strings.NewReader(`{"providerId":"provider-1","messages":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header = scopedRequest(http.MethodPost, "/", nil).Header
	client := server.Client()
	client.Timeout = 2 * time.Second
	response, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	got := make([]byte, len(first))
	if _, err := io.ReadFull(response.Body, got); err != nil || string(got) != first {
		t.Fatalf("first live record = %q, err = %v", got, err)
	}
	if runtime.request.Method != http.MethodPost || runtime.request.Path != "/local-inference/stream" {
		t.Fatalf("runtime request = %s %s", runtime.request.Method, runtime.request.Path)
	}
	forwarded, err := io.ReadAll(runtime.request.Body)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"provider":{"id":"provider-1","model":"model-1","baseUrl":"","apiKey":"","contextWindow":0,"maxOutputTokens":0,"supportsImageInput":false},"request":{"messages":[],"providerId":"provider-1"}}`
	if string(forwarded) != want {
		t.Fatalf("runtime request body = %s", forwarded)
	}
}

func TestLocalMediaInjectsTheAuthorizedCapabilitySnapshot(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"kind":"image","files":[]}`)),
	})
	request := scopedRequest(
		http.MethodPost,
		"/local-inference/media",
		strings.NewReader(`{"tool":"generate_images","ownerRef":"owner","input":{"prompts":["sunset"]}}`),
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if runtime.request.Path != "/local-inference/media" {
		t.Fatalf("runtime path = %s", runtime.request.Path)
	}
	var forwarded struct {
		Media   application.RuntimeMediaCapabilities `json:"media"`
		Request map[string]any                       `json:"request"`
	}
	if err := json.NewDecoder(runtime.request.Body).Decode(&forwarded); err != nil {
		t.Fatal(err)
	}
	if forwarded.Media.Providers == nil {
		t.Fatal("resolved media capability was not injected")
	}
	if forwarded.Request["tool"] != "generate_images" || forwarded.Request["ownerRef"] != "owner" {
		t.Fatalf("forwarded request = %#v", forwarded.Request)
	}
}

func TestLocalMediaReferencePreparationPassesSmallMetadataWithoutResolvingCapabilities(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"uploadId":"upload"}`)),
	})
	body := `{"ownerRef":"` + strings.Repeat("a", 64) + `","index":0,"path":"reference.png","filename":"reference.png","mediaType":"image/png","sizeBytes":4,"sha256":"` + strings.Repeat("b", 64) + `"}`
	request := scopedRequest(http.MethodPost, "/local-inference/media/references", strings.NewReader(body))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != http.MethodPost || runtime.request.Path != "/local-inference/media/references" {
		t.Fatalf("runtime request = %s %s", runtime.request.Method, runtime.request.Path)
	}
	var forwarded map[string]any
	if err := json.NewDecoder(runtime.request.Body).Decode(&forwarded); err != nil {
		t.Fatal(err)
	}
	if _, injected := forwarded["media"]; injected || forwarded["path"] != "reference.png" || forwarded["ownerRef"] != strings.Repeat("a", 64) {
		t.Fatalf("forwarded request = %#v", forwarded)
	}
}

func TestLocalMediaCancellationPassesThroughWithoutResolvingCapabilities(t *testing.T) {
	handler, runtime := testRouter(&http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"status":"cancelled"}`)),
	})
	body := `{"tool":"generate_video","ownerRef":"` + strings.Repeat("a", 64) + `"}`
	request := scopedRequest(http.MethodPost, "/local-inference/media/cancel", strings.NewReader(body))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if runtime.request.Method != http.MethodPost || runtime.request.Path != "/local-inference/media/cancel" {
		t.Fatalf("runtime request = %s %s", runtime.request.Method, runtime.request.Path)
	}
	forwarded, err := io.ReadAll(runtime.request.Body)
	if err != nil {
		t.Fatal(err)
	}
	if string(forwarded) != body {
		t.Fatalf("runtime request body = %s", forwarded)
	}
}

func TestStepProviderRequiresRuntimeIdentityAndMappedSession(t *testing.T) {
	handler, _ := testRouter(nil)
	for _, tc := range []struct {
		caller, token, session string
		status                 int
	}{
		{"chat", "runtime-test", "runtime-thread", 401}, {"runtime", "invalid", "runtime-thread", 401}, {"runtime", "runtime-test", "unknown", 500}, {"runtime", "runtime-test", "runtime-thread", 200},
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
	body := `{"provider_id":"provider-1","plugin_activations":[]}`
	for _, tc := range []struct {
		caller, token, session string
		status                 int
	}{
		{"chat", "runtime-test", "runtime-thread", 401},
		{"runtime", "invalid", "runtime-thread", 401},
		{"runtime", "runtime-test", "unknown", 500},
		{"runtime", "runtime-test", "runtime-thread", 200},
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
	handler, upstream := testRouter(&http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"messages":[{"id":"older","session_id":"runtime-thread"}],"branches":[],"history_cursor":null}`))})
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
	if response.Code != 200 || upstream.request.Path != "/v1/sessions/runtime-thread/history?cursor=older" || !strings.Contains(response.Body.String(), `"conversation_id":"chat-conversation"`) {
		t.Fatalf("history status %d, upstream %q, page %s", response.Code, upstream.request.Path, response.Body.String())
	}
	invalid := httptest.NewRecorder()
	handler.ServeHTTP(invalid, scopedRequest(http.MethodGet, "/conversations?cursor=broken", nil))
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("invalid list cursor status %d", invalid.Code)
	}
}
