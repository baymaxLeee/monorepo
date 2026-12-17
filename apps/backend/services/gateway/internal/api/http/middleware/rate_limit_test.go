package middleware

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestTrustedClientIPUsesLastForwardedHop(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("X-Forwarded-For", "198.51.100.10, 203.0.113.20")
	var key string
	handler := testHandler(TrustedClientIP(true), func(c *gin.Context) { key = rateLimitKey(c) })
	handler.ServeHTTP(httptest.NewRecorder(), request)
	if key != "ip:203.0.113.20" {
		t.Fatalf("rate limit key = %q", key)
	}
}

type windowCounter struct {
	count int64
	err   error
}

func (c windowCounter) IncrementWindow(context.Context, string, time.Time, time.Duration) (int64, error) {
	return c.count, c.err
}

func TestRateLimitAdmission(t *testing.T) {
	for _, tc := range []struct {
		counter windowCounter
		status  int
	}{
		{windowCounter{count: 1}, http.StatusOK},
		{windowCounter{count: 2}, http.StatusTooManyRequests},
		{windowCounter{err: errors.New("unavailable")}, http.StatusServiceUnavailable},
	} {
		called := false
		engine := gin.New()
		engine.Use(RateLimit(tc.counter, 1, time.Minute))
		engine.GET("/limited", func(*gin.Context) { called = true })
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/limited", nil))
		if called != (tc.status == http.StatusOK) || response.Code != tc.status {
			t.Fatalf("upstream called=%v status=%d want=%d", called, response.Code, tc.status)
		}
		if tc.status == http.StatusTooManyRequests && response.Header().Get("Retry-After") == "" {
			t.Fatal("missing Retry-After")
		}
	}
}
