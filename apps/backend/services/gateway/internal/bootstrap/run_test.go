package bootstrap

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/example/monorepo/gateway/internal/bootstrap/config"
)

func TestToolsRoutesUseConfiguredUpstream(t *testing.T) {
	t.Chdir(t.TempDir())
	tools := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Caller-Service") != "gateway" || r.Header.Get("X-Internal-Token") != "test-workload" {
			t.Error("missing gateway identity")
		}
		w.Header().Set("X-Received-Path", r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer tools.Close()
	t.Setenv("ENVIRONMENT", config.EnvDevelopment)
	t.Setenv("RATE_LIMIT_ENABLED", "false")
	t.Setenv("TOOLS_SERVICE_URL", tools.URL)
	t.Setenv("INTERNAL_API_TOKEN", "test-workload")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	request := func(gateway *httptest.Server, path string) *http.Response {
		t.Helper()
		response, err := gateway.Client().Post(gateway.URL+"/api/tools-server"+path, "application/json", nil)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		return response
	}
	authenticated := httptest.NewServer(buildRouter(cfg, nil))
	defer authenticated.Close()
	if w := request(authenticated, "/search"); w.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated search returned %d", w.StatusCode)
	}
	// Isolate the proxy from IAM after checking the default authentication boundary.
	cfg.OptionalAuthPathPrefixes = []string{"/api/tools-server"}
	router := httptest.NewServer(buildRouter(cfg, nil))
	defer router.Close()
	for _, path := range []string{"/search", "/generations", "/generations/references", "/generations/cancel"} {
		w := request(router, path)
		if w.StatusCode != http.StatusNoContent || w.Header.Get("X-Received-Path") != path {
			t.Errorf("%s did not reach the configured Tools upstream, status %d", path, w.StatusCode)
		}
	}
}
