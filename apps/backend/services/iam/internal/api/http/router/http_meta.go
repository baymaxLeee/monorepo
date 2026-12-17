package router

import (
	"net"
	"net/http"
	"strings"

	"github.com/example/monorepo/iam/internal/application"
	"go.opentelemetry.io/otel/trace"
)

func UserAgent(r *http.Request) string {
	ua := r.UserAgent()
	if len(ua) > 512 {
		return ua[:512]
	}
	return ua
}

func ClientIP(r *http.Request) string {
	for _, header := range []string{"X-Forwarded-For", "X-Real-IP"} {
		value := strings.TrimSpace(strings.Split(r.Header.Get(header), ",")[0])
		if value != "" {
			return value
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

// AuditMetaFromHTTP reads the actor from the verified access token and the
// trace id from the active OpenTelemetry span.
func AuditMetaFromHTTP(r *http.Request, actorUserID string) application.AuditMeta {
	spanContext := trace.SpanContextFromContext(r.Context())
	traceID := ""
	if spanContext.IsValid() {
		traceID = spanContext.TraceID().String()
	}
	return application.AuditMeta{
		ActorUserID: actorUserID,
		TraceID:     traceID,
	}
}

func RequestMetaFromHTTP(r *http.Request) application.RequestMeta {
	return application.RequestMeta{UserAgent: UserAgent(r), IPAddress: ClientIP(r)}
}
