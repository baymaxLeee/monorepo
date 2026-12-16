package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"

	"github.com/example/monorepo/httpserver-go"
)

func Index(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"service": "gateway",
		"docs":    "/healthz | /api/iam-server/* | /api/admin-server/*",
	})
}

func NewServiceProxy(upstream, service, externalPrefix string, defaultTimeout time.Duration) http.Handler {
	return &internalPathGuard{
		inner:          newReverseProxy(upstream, service, externalPrefix, defaultTimeout, "", ""),
		externalPrefix: externalPrefix,
	}
}

func NewAuthenticatedServiceProxy(upstream, service, externalPrefix string, defaultTimeout time.Duration, caller, token string) http.Handler {
	return &internalPathGuard{
		inner:          newReverseProxy(upstream, service, externalPrefix, defaultTimeout, caller, token),
		externalPrefix: externalPrefix,
	}
}

// internalPathGuard rejects a service's `/internal/*` subtree at the edge.
// Those routes trust the shared S2S token and are meant to be reachable only
// from sibling services on the cluster network (e.g. admin returns decrypted
// provider secrets there) — the gateway must never forward them regardless of
// what a client sends, so this runs before the request reaches the proxy.
type internalPathGuard struct {
	inner          http.Handler
	externalPrefix string
}

func (g *internalPathGuard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := stripServicePrefix(r.URL.Path, g.externalPrefix)
	if isInternalPath(path) || !publicPlatformOperation(g.externalPrefix, r.Method, path) {
		writeProblem(w, http.StatusNotFound, "not_found", "the requested resource was not found")
		return
	}
	g.inner.ServeHTTP(w, r)
}

// Workload credentials are only attached to public operations. The Workflow
// handler and model invocation API have their own internal authenticators.
func publicPlatformOperation(prefix, method, path string) bool {
	switch prefix {
	case "/api/tools-server":
		if method != http.MethodPost {
			return false
		}
		switch path {
		case "/search", "/generations", "/generations/references", "/generations/cancel":
			return true
		}
		return false
	case "/api/ai-gateway-server":
		return path == "/providers" || strings.HasPrefix(path, "/providers/") || strings.HasPrefix(path, "/quotas/users/") || strings.HasPrefix(path, "/models/")
	default:
		return true
	}
}

func isInternalPath(path string) bool {
	return path == "/internal" || strings.HasPrefix(path, "/internal/")
}

func newReverseProxy(upstream, service, externalPrefix string, defaultTimeout time.Duration, caller, token string) http.Handler {
	target, err := url.Parse(strings.TrimRight(upstream, "/"))
	if err != nil {
		panic("invalid " + service + " upstream url: " + err.Error())
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.Transport = otelhttp.NewTransport(&routeAwareTransport{
		service:   service,
		ordinary:  newUpstreamTransport(defaultTimeout),
		streaming: newStreamingUpstreamTransport(),
	})
	originalDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		incomingPath := req.URL.Path
		originalDirector(req)
		req.URL.Path = stripServicePrefix(incomingPath, externalPrefix)
		req.URL.RawPath = ""
		req.Host = target.Host
		if caller != "" && token != "" {
			req.Header.Set("X-Caller-Service", caller)
			req.Header.Set("X-Internal-Token", token)
		}
		slog.Info("proxy",
			"trace_id", httpserver.TraceID(req.Context()),
			"service", service,
			"to", target.String()+req.URL.Path,
			"from_path", incomingPath,
		)
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		slog.Error("proxy_error",
			"trace_id", httpserver.TraceID(r.Context()),
			"err", err,
			"path", r.URL.Path,
		)
		status, title, detail := http.StatusBadGateway, "bad_gateway", "the upstream service is unavailable"
		var networkError net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &networkError) && networkError.Timeout()) {
			status, title, detail = http.StatusGatewayTimeout, "gateway_timeout", "the upstream service timed out"
		}
		writeProblem(w, status, title, detail)
	}
	proxy.FlushInterval = -1
	return &deadlineAwareProxy{
		inner: proxy, service: service, externalPrefix: externalPrefix, defaultTimeout: defaultTimeout,
	}
}

func newUpstreamTransport(defaultTimeout time.Duration) *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 32
	transport.ResponseHeaderTimeout = defaultTimeout
	return transport
}

func newStreamingUpstreamTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 32
	transport.ResponseHeaderTimeout = 0
	return transport
}

type routeAwareTransport struct {
	service   string
	ordinary  http.RoundTripper
	streaming http.RoundTripper
}

func (t *routeAwareTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if isLongLivedRequest(t.service, request.Method, request.URL.Path) {
		return t.streaming.RoundTrip(request)
	}
	return t.ordinary.RoundTrip(request)
}

func isLongLivedRequest(service, method, path string) bool {
	return ((service == "chat-server" || service == "canvas-server") && strings.HasPrefix(path, "/conversations/") && strings.HasSuffix(path, "/stream")) ||
		(method == http.MethodPost && ((service == "ai-gateway-server" && strings.HasPrefix(path, "/models/") && strings.HasSuffix(path, "/responses")) || (service == "tools-server" && path == "/generations"))) ||
		(service == "canvas-server" && method == http.MethodGet && strings.HasSuffix(path, "/events"))
}

func isLargeTransferRequest(service, method, path string) bool {
	return (service == "storage-server" &&
		(method == http.MethodPut || method == http.MethodPost || method == http.MethodGet || method == http.MethodHead)) ||
		(service == "tools-server" && method == http.MethodPost && path == "/generations")
}

type deadlineAwareProxy struct {
	inner          http.Handler
	service        string
	externalPrefix string
	defaultTimeout time.Duration
}

func (p *deadlineAwareProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := stripServicePrefix(r.URL.Path, p.externalPrefix)
	rc := http.NewResponseController(w)
	longLived := isLongLivedRequest(p.service, r.Method, path)
	largeTransfer := isLargeTransferRequest(p.service, r.Method, path)
	if longLived {
		_ = rc.SetWriteDeadline(time.Time{})
	}
	if largeTransfer {
		_ = rc.SetReadDeadline(time.Time{})
		_ = rc.SetWriteDeadline(time.Time{})
	}
	if !longLived && !largeTransfer {
		ctx, cancel := context.WithTimeout(r.Context(), p.defaultTimeout)
		defer cancel()
		r = r.WithContext(ctx)
	}
	p.inner.ServeHTTP(w, r)
}

func stripServicePrefix(path, prefix string) string {
	next := strings.TrimPrefix(path, prefix)
	if next == "" {
		return "/"
	}
	if !strings.HasPrefix(next, "/") {
		return "/" + next
	}
	return next
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeProblem(w http.ResponseWriter, status int, title, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":   "about:blank",
		"title":  title,
		"detail": detail,
		"status": status,
	})
}
