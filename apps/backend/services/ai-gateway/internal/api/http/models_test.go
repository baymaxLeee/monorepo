package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/example/monorepo/ai-gateway/internal/domain"
	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

type modelFixture struct {
	application.Repository
	provider                     domain.Provider
	reserved                     []application.ReserveInput
	calls, captures, settlements int
	upstream, stream             string
	quota                        error
	usage                        domain.Usage
	exact                        bool
}

func (f *modelFixture) Get(_ context.Context, provider, workspace, tenant string) (domain.Provider, error) {
	if provider != f.provider.ID || workspace != "workspace" || tenant != "tenant" {
		return domain.Provider{}, application.NotFound("unavailable")
	}
	return f.provider, nil
}
func (f *modelFixture) Now() time.Time { return time.Unix(1234, 0) }
func (f *modelFixture) Reserve(_ context.Context, input application.ReserveInput) (domain.Attempt, domain.Balance, error) {
	f.reserved = append(f.reserved, input)
	return domain.Attempt{}, domain.Balance{}, f.quota
}
func (f *modelFixture) Capture(context.Context, domain.Attempt, time.Time) error {
	f.captures++
	return nil
}
func (f *modelFixture) Settle(_ context.Context, _ domain.Attempt, usage domain.Usage, exact bool, _ time.Time) (domain.Balance, error) {
	f.settlements++
	f.usage = usage
	f.exact = exact
	return domain.Balance{}, nil
}
func (f *modelFixture) Do(req *http.Request) (*http.Response, error) {
	f.calls++
	body, err := io.ReadAll(req.Body)
	if err != nil {
		return nil, err
	}
	f.upstream = string(body)
	return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(f.stream))}, nil
}

func TestStatelessModelBoundary(t *testing.T) {
	recorder := tracetest.NewSpanRecorder()
	previous := otel.GetTracerProvider()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder))
	otel.SetTracerProvider(provider)
	t.Cleanup(func() {
		otel.SetTracerProvider(previous)
		_ = provider.Shutdown(context.Background())
	})
	checkEvents := func(want string) {
		t.Helper()
		spans := recorder.Ended()
		if len(spans) == 0 {
			t.Fatal("missing model request span")
		}
		var names []string
		for _, event := range spans[len(spans)-1].Events() {
			if strings.HasPrefix(event.Name, "model.") {
				if len(event.Attributes) != 0 {
					t.Fatal("model milestones must not contain payloads")
				}
				names = append(names, event.Name)
			}
		}
		if got := strings.Join(names, " "); got != want {
			t.Fatalf("model milestones %q, want %q", got, want)
		}
	}
	window, limit := 8192, 4096
	f := &modelFixture{provider: domain.Provider{ID: "p", Kind: "chat", Model: "fixture", IsEnabled: true, ContextWindow: &window, MaxOutputTokens: &limit, BaseURL: "https://private.example/v1", APIKeyEncrypted: "hidden"}}
	service := &application.Service{Repository: f, Cipher: providerCipherStub{}, Transport: f, Clock: f}
	handler := New(service, application.ProviderService{}, nil, func(caller, token string) bool { return caller == "gateway" && token == "edge" })
	send := func(body, tag, workspace string) *httptest.ResponseRecorder {
		method, path := http.MethodGet, "/models/p"
		if body != "" {
			method = http.MethodPost
			path += "/responses"
		}
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		for k, v := range map[string]string{"X-Caller-Service": "gateway", "X-Internal-Token": "edge", "X-Auth-Workspace-ID": workspace, "X-Auth-Tenant-ID": "tenant", "X-Auth-User-ID": "member", "If-Match": tag} {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	if w := send("", "", ""); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := send("", "", "other"); w.Code != 404 {
		t.Fatal(w.Code)
	}
	config := send("", "", "workspace")
	tag := config.Header().Get("ETag")
	var public map[string]any
	if config.Code != 200 || json.Unmarshal(config.Body.Bytes(), &public) != nil || len(public) != 6 || len(tag) != 66 || config.Header().Get("Cache-Control") != "no-store" || strings.Contains(config.Body.String(), "private") || strings.Contains(config.Body.String(), "hidden") {
		t.Fatal(config.Body.String())
	}
	body := `{"model":"fixture","stream":true,"store":false,"input":[{"role":"user","content":[{"type":"input_text","text":"go"}]},{"type":"function_call","call_id":"c","name":"bash","arguments":"{}"},{"type":"function_call_output","call_id":"c","output":"ok"}],"tools":[{"type":"function","name":"bash","parameters":{},"strict":false}],"max_output_tokens":4096,"include":["reasoning.encrypted_content"],"reasoning":{"effort":"medium","summary":"detailed"}}`
	for _, mutation := range [][2]string{{"false", "true"}, {"fixture", "wrong"}, {"4096", "4097"}, {`"model":`, `"previous_response_id":"id","model":`}, {`"function"`, `"web_search"`}, {`"input_text","text":"go"`, `"input_image","image_url":"https://example.org"`}} {
		if w := send(strings.Replace(body, mutation[0], mutation[1], 1), tag, "workspace"); w.Code != 400 {
			t.Fatalf("invalid input %q returned %d", mutation, w.Code)
		}
	}
	if w := send(body, "", "workspace"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	f.provider.UpdatedAt = f.Now()
	if w := send(body, tag, "workspace"); w.Code != 409 || len(f.reserved) != 0 {
		t.Fatal("configuration change must fail before reservation", w.Code)
	}
	tag = send("", "", "workspace").Header().Get("ETag")
	f.quota = domain.ErrQuotaExceeded
	if w := send(body, tag, "workspace"); w.Code != 429 || !strings.Contains(w.Body.String(), "USER_TOKEN_QUOTA_EXCEEDED") || f.calls != 0 || f.captures != 0 {
		t.Fatal(w.Code)
	}
	checkEvents("")
	f.quota = nil
	f.stream = ": ping\n\ndata: " + `{"type":"response.output_text.delta","delta":"ok"}` + "\r\n\r\ndata: " + `{"type":"response.completed","response":{"status":"completed","instructions":"private","usage":{"input_tokens":10,"output_tokens":5}}}` + "\n\n"
	w := send(body, tag, "workspace")
	checkEvents("model.request model.headers model.first_output model.first_text")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "response.completed") || strings.Contains(w.Body.String(), "private") || strings.Contains(f.upstream, "encrypted_content") || len(f.reserved) != 2 || f.reserved[1].UserID != "member" || f.reserved[1].ProductKey != "local" || f.calls != 1 || f.captures != 1 || f.settlements != 1 || !f.exact || f.usage.ChargedTokens() != 15 {
		t.Fatalf("invalid stream or settlement %d %s usage=%+v", w.Code, w.Body.String(), f.usage)
	}
	f.stream = "data: " + `{"type":"response.output_text.delta","delta":"partial"}` + "\n\ndata: " + `{"type":"response.failed","error":{"message":"private"}}` + "\n\n"
	if w = send(body, tag, "workspace"); !strings.Contains(w.Body.String(), "partial") || strings.Contains(w.Body.String(), "private") || f.exact || f.settlements != 2 {
		t.Fatal("interrupted stream must settle without emitting provider diagnostics")
	}
	checkEvents("model.request model.headers model.first_output model.first_text")
	const metadata = ": ping\n\ndata: {\"type\":\"response.created\"}\n\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"message\",\"content\":[]}}\n\n"
	f.stream = metadata + "data: {\"type\":\"response.failed\"}\n\n"
	send(body, tag, "workspace")
	checkEvents("model.request model.headers")
	f.stream = metadata + "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\"}}\n\n"
	send(body, tag, "workspace")
	checkEvents("model.request model.headers model.first_output")
	f.stream = metadata + strings.Repeat("data: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"thought\"}\n\n", 2) + strings.Repeat("data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n", 2)
	send(body, tag, "workspace")
	checkEvents("model.request model.headers model.first_output model.first_text")
}
