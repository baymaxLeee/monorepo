package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	readCleared  bool
	writeCleared bool
}

func (w *deadlineRecorder) SetWriteDeadline(deadline time.Time) error {
	w.writeCleared = deadline.IsZero()
	return nil
}

func (w *deadlineRecorder) SetReadDeadline(deadline time.Time) error {
	w.readCleared = deadline.IsZero()
	return nil
}

func TestCanvasEventStreamClearsEdgeWriteDeadline(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{http.MethodGet, "/api/canvas-server/projects/p/canvases/c/events", true},
		{http.MethodGet, "/api/canvas-server/projects/p/canvases/c/nodes", false},
	} {
		proxy := &deadlineAwareProxy{service: "canvas-server", externalPrefix: "/api/canvas-server", inner: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })}
		writer := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		proxy.ServeHTTP(writer, httptest.NewRequest(tc.method, tc.path, nil))
		if writer.writeCleared != tc.want {
			t.Errorf("%s cleared deadline = %v, want %v", tc.path, writer.writeCleared, tc.want)
		}
	}
}

func TestChatLongLivedRequestsClearEdgeDeadlines(t *testing.T) {
	for _, tc := range []struct {
		method    string
		path      string
		wantRead  bool
		wantWrite bool
	}{
		{http.MethodPost, "/api/chat-server/conversations/conversation/stream", false, true},
		{http.MethodGet, "/api/chat-server/conversations", false, false},
	} {
		proxy := &deadlineAwareProxy{service: "chat-server", externalPrefix: "/api/chat-server", inner: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })}
		writer := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		proxy.ServeHTTP(writer, httptest.NewRequest(tc.method, tc.path, nil))
		if writer.readCleared != tc.wantRead || writer.writeCleared != tc.wantWrite {
			t.Errorf(
				"%s cleared read/write deadlines = %v/%v, want %v/%v",
				tc.path, writer.readCleared, writer.writeCleared, tc.wantRead, tc.wantWrite,
			)
		}
	}
}

func TestUpstreamTransportUsesGatewayDefaultTimeout(t *testing.T) {
	const defaultTimeout = 60 * time.Second
	transport := newUpstreamTransport(defaultTimeout)

	if transport.ResponseHeaderTimeout != defaultTimeout {
		t.Fatalf("response header timeout = %s, want %s", transport.ResponseHeaderTimeout, defaultTimeout)
	}
}

func TestStreamingUpstreamTransportHasNoResponseHeaderTimeout(t *testing.T) {
	transport := newStreamingUpstreamTransport()

	if transport.ResponseHeaderTimeout != 0 {
		t.Fatalf("stream response header timeout = %s, want none", transport.ResponseHeaderTimeout)
	}
}

func TestGatewayDefaultTimeoutExcludesLongLivedTransfers(t *testing.T) {
	const defaultTimeout = 60 * time.Second
	for _, tc := range []struct {
		service string
		method  string
		prefix  string
		path    string
		want    bool
	}{
		{"chat-server", http.MethodGet, "/api/chat-server", "/api/chat-server/conversations/c", true},
		{"chat-server", http.MethodPost, "/api/chat-server", "/api/chat-server/conversations/c/stream", false},
		{"canvas-server", http.MethodPost, "/api/canvas-server", "/api/canvas-server/conversations/c/stream", false},
		{"canvas-server", http.MethodGet, "/api/canvas-server", "/api/canvas-server/conversations/c/agents/stream", false},
		{"ai-gateway-server", http.MethodPost, "/api/ai-gateway-server", "/api/ai-gateway-server/models/id/responses", false},
		{"tools-server", http.MethodPost, "/api/tools-server", "/api/tools-server/generations", false},
		{"canvas-server", http.MethodGet, "/api/canvas-server", "/api/canvas-server/projects/p/canvases/c/events", false},
		{"storage-server", http.MethodPut, "/api/storage-server", "/api/storage-server/uploads/u", false},
	} {
		t.Run(tc.service+tc.path, func(t *testing.T) {
			var gotDeadline bool
			proxy := &deadlineAwareProxy{
				service: tc.service, externalPrefix: tc.prefix, defaultTimeout: defaultTimeout,
				inner: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, gotDeadline = r.Context().Deadline()
					w.WriteHeader(http.StatusOK)
				}),
			}
			proxy.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
			if gotDeadline != tc.want {
				t.Fatalf("context has deadline = %v, want %v", gotDeadline, tc.want)
			}
		})
	}
}

func TestOrdinaryUpstreamTimeoutReturnsGatewayTimeout(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	proxy := NewServiceProxy(upstream.URL, "iam-server", "/api/iam-server", 10*time.Millisecond)
	recorder := httptest.NewRecorder()

	proxy.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/iam-server/users", nil))

	if recorder.Code != http.StatusGatewayTimeout {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusGatewayTimeout)
	}
}

func TestAuthenticatedServiceProxyReplacesCallerCredentials(t *testing.T) {
	t.Parallel()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Caller-Service") != "gateway" || r.Header.Get("X-Internal-Token") != "gateway-secret" {
			t.Errorf("upstream credentials = %q %q", r.Header.Get("X-Caller-Service"), r.Header.Get("X-Internal-Token"))
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	proxy := NewAuthenticatedServiceProxy(upstream.URL, "ai-gateway-server", "/api/ai-gateway-server", time.Second, "gateway", "gateway-secret")
	request := httptest.NewRequest(http.MethodGet, "/api/ai-gateway-server/providers", nil)
	request.Header.Set("X-Caller-Service", "attacker")
	request.Header.Set("X-Internal-Token", "attacker-secret")
	response := httptest.NewRecorder()
	proxy.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("status = %d", response.Code)
	}
}

func TestPublicPlatformRoutesExcludeInternalWork(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		prefix, method, path string
		allowed              bool
	}{
		{"/api/tools-server", "POST", "/search", true},
		{"/api/tools-server", "POST", "/generations", true},
		{"/api/tools-server", "POST", "/generations/cancel", true},
		{"/api/tools-server", "POST", "/generations/references", true},
		{"/api/tools-server", "GET", "/generations", false},
		{"/api/tools-server", "POST", "/.well-known/workflow/v1/flow", false},
		{"/api/tools-server", "POST", "/tasks", false},
		{"/api/ai-gateway-server", "POST", "/v1/responses", false},
		{"/api/ai-gateway-server", "POST", "/models/provider/responses", true},
	} {
		proxy := &internalPathGuard{externalPrefix: tc.prefix, inner: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })}
		recorder := httptest.NewRecorder()
		proxy.ServeHTTP(recorder, httptest.NewRequest(tc.method, tc.prefix+tc.path, nil))
		want := http.StatusNotFound
		if tc.allowed {
			want = http.StatusNoContent
		}
		if recorder.Code != want {
			t.Fatalf("%s %s got %d", tc.method, tc.path, recorder.Code)
		}
	}
}
