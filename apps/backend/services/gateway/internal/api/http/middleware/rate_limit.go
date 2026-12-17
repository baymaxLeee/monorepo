package middleware

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

var rateLimitSkipPaths = map[string]bool{"/livez": true, "/readyz": true, "/healthz": true}

const clientIPKey = "client_ip"

type WindowCounter interface {
	IncrementWindow(context.Context, string, time.Time, time.Duration) (int64, error)
}

func RateLimit(client WindowCounter, requestLimit int, window time.Duration) gin.HandlerFunc {
	return func(c *gin.Context) {
		w, r := c.Writer, c.Request
		if rateLimitSkipPaths[r.URL.Path] {
			c.Next()
			return
		}
		key := rateLimitKey(c)
		windowStart := time.Now().UTC().Truncate(window)
		count, err := client.IncrementWindow(r.Context(), key, windowStart, window)
		if err != nil {
			abortProblem(c, http.StatusServiceUnavailable, "Service Unavailable", "请求限流服务暂时不可用")
			return
		}
		w.Header().Set("X-RateLimit-Limit", strconv.Itoa(requestLimit))
		w.Header().Set("X-RateLimit-Remaining", strconv.FormatInt(max(0, int64(requestLimit)-count), 10))
		w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(windowStart.Add(window).Unix(), 10))
		if count > int64(requestLimit) {
			w.Header().Set("Retry-After", strconv.Itoa(max(1, int(time.Until(windowStart.Add(window)).Seconds()))))
			abortProblem(c, http.StatusTooManyRequests, "Too Many Requests", "请求过于频繁，请稍后再试")
			return
		}
		c.Next()
	}
}

func rateLimitKey(c *gin.Context) string {
	r := c.Request
	if userID := r.Header.Get(HeaderAuthUserID); userID != "" {
		return "user:" + userID
	}
	ip, _ := c.Get(clientIPKey)
	address, _ := ip.(netip.Addr)
	if address.IsValid() {
		return "ip:" + address.Unmap().String()
	}
	return "unresolved"
}

func TrustedClientIP(deployed bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		r := c.Request
		var value string
		if deployed {
			entries := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
			for index := len(entries) - 1; index >= 0; index-- {
				if value = strings.TrimSpace(entries[index]); value != "" {
					break
				}
			}
		} else if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			value = host
		}
		if ip, err := netip.ParseAddr(strings.Trim(value, "[]")); err == nil {
			c.Set(clientIPKey, ip.Unmap())
		}
		c.Next()
	}
}

func SessionOriginGuard(allowedOrigins []string, deployed bool) gin.HandlerFunc {
	allowed := make(map[string]struct{}, len(allowedOrigins))
	for _, origin := range allowedOrigins {
		if origin != "*" {
			allowed[origin] = struct{}{}
		}
	}
	return func(c *gin.Context) {
		r := c.Request
		if deployed && r.Method == http.MethodPost &&
			(r.URL.Path == "/api/iam-server/refresh" || r.URL.Path == "/api/iam-server/logout") {
			origin := r.Header.Get("Origin")
			if _, ok := allowed[origin]; !ok {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": http.StatusText(http.StatusForbidden)})
				return
			}
		}
		c.Next()
	}
}
