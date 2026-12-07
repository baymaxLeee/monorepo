package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/gin-gonic/gin"
)

func TestManagementRoutesRequireEdgeGatewayIdentity(t *testing.T) {
	t.Parallel()
	handler := New(nil, application.ProviderService{}, nil, func(caller, token string) bool {
		return caller == "gateway" && token == "gateway-secret"
	})
	for _, headers := range []map[string]string{
		nil,
		{"X-Caller-Service": "canvas", "X-Internal-Token": "gateway-secret"},
		{"X-Caller-Service": "gateway", "X-Internal-Token": "canvas-secret"},
	} {
		request := httptest.NewRequest(http.MethodGet, "/providers", nil)
		for name, value := range headers {
			request.Header.Set(name, value)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("headers=%v status=%d, want %d", headers, response.Code, http.StatusUnauthorized)
		}
	}
}

func TestQuotaExceededResponseIncludesCurrentBalance(t *testing.T) {
	t.Parallel()
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	balance := domain.Balance{LimitTokens: 100, UsedTokens: 80, ReservedTokens: 20, RemainingTokens: 0}
	writeProxyError(context, errors.Join(domain.ErrQuotaExceeded), balance)
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status=%d", response.Code)
	}
	var body struct {
		Code    string         `json:"code"`
		Balance domain.Balance `json:"balance"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Code != "USER_TOKEN_QUOTA_EXCEEDED" || body.Balance != balance {
		t.Fatalf("response=%+v", body)
	}
}
