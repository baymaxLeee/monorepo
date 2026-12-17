package middleware

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestIdentityPropagationAllowsAssetDeliveryCapabilitiesOnly(t *testing.T) {
	t.Parallel()

	handler := testHandler(IdentityPropagation(
		func(string, time.Time) (Claims, error) { return Claims{}, errors.New("invalid token") },
		[]string{"/api/storage-server/media"},
		nil,
		nil,
	), func(c *gin.Context) { c.Status(http.StatusNoContent) })

	tests := []struct {
		name       string
		path       string
		wantStatus int
	}{
		{
			name:       "signed media route reaches asset without bearer token",
			path:       "/api/storage-server/media/asset/revisions/revision/content?expires=1&signature=value",
			wantStatus: http.StatusNoContent,
		},
		{
			name:       "asset control plane remains protected",
			path:       "/api/storage-server/assets",
			wantStatus: http.StatusUnauthorized,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, test.path, nil)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != test.wantStatus {
				t.Fatalf("status = %d, want %d", response.Code, test.wantStatus)
			}
		})
	}
}

func TestRejectedIdentityNeverReachesHandler(t *testing.T) {
	for _, token := range []string{"", "Bearer invalid"} {
		called := false
		handler := testHandler(IdentityPropagation(func(string, time.Time) (Claims, error) { return Claims{}, errors.New("invalid") }, nil, nil, nil), func(*gin.Context) { called = true })
		request := httptest.NewRequest(http.MethodGet, "/private", nil)
		request.Header.Set("Authorization", token)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if called || response.Code != http.StatusUnauthorized {
			t.Fatalf("handler called=%v status=%d", called, response.Code)
		}
	}
}
