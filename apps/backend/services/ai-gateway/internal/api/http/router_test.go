package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/gin-gonic/gin"
)

type providerRepositoryStub struct {
	application.ProviderRepository
	provider domain.Provider
}

func (stub providerRepositoryStub) List(context.Context, string, string) ([]domain.Provider, error) {
	return []domain.Provider{stub.provider}, nil
}

func (stub providerRepositoryStub) Get(context.Context, string, string, string) (domain.Provider, error) {
	return stub.provider, nil
}

type providerCipherStub struct{ application.SecretCipher }

func (providerCipherStub) Decrypt(string) (string, error) { return "sk-secret-value", nil }

type providerErrorClassifierStub struct{}

func (providerErrorClassifierStub) IsNotFound(error) bool { return false }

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

func TestProviderQueriesAreAvailableToAuthenticatedMembers(t *testing.T) {
	t.Parallel()
	provider := domain.Provider{
		ID: "provider-1", UserID: "operator", WorkspaceID: "workspace", TenantID: "tenant",
		Model: "model-1", Kind: "chat", BaseURL: "https://example.com/v1", APIKeyEncrypted: "ciphertext",
		IsDefault: true, IsEnabled: true,
	}
	handler := New(nil, application.ProviderService{
		Repository: providerRepositoryStub{provider: provider},
		Keys:       providerCipherStub{},
		Errors:     providerErrorClassifierStub{},
	}, nil, func(caller, token string) bool { return caller == "gateway" && token == "gateway-secret" })

	for _, target := range []string{"/providers", "/providers/provider-1"} {
		request := httptest.NewRequest(http.MethodGet, target, nil)
		request.Header.Set("X-Caller-Service", "gateway")
		request.Header.Set("X-Internal-Token", "gateway-secret")
		request.Header.Set("X-Auth-User-ID", "member")
		request.Header.Set("X-Auth-Tenant-ID", "tenant")
		request.Header.Set("X-Auth-Workspace-ID", "workspace")
		request.Header.Set("X-Auth-Workspace-Role", "member")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("target=%s status=%d body=%s", target, response.Code, response.Body.String())
		}
		if strings.Contains(response.Body.String(), "sk-secret-value") || !strings.Contains(response.Body.String(), `"api_key_masked"`) {
			t.Fatalf("target=%s exposed an invalid credential shape: %s", target, response.Body.String())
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
		Message string         `json:"message"`
		Balance domain.Balance `json:"balance"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Code != "USER_TOKEN_QUOTA_EXCEEDED" || body.Balance != balance || body.Message != "当前可用 AI token 额度不足以预留本次请求。" {
		t.Fatalf("response=%+v", body)
	}
}

func TestProviderFailureBeforeAndAfterFirstEvent(t *testing.T) {
	for _, started := range []bool{false, true} {
		writer := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(writer)
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/responses", nil)
		c.Header("Content-Type", "text/event-stream")
		c.Status(http.StatusOK)
		const event = "data: partial\n\n"
		if started {
			_, _ = c.Writer.Write([]byte(event))
		}
		finishProxyError(c, errors.New("upstream interrupted"), domain.Balance{})
		if started {
			if writer.Code != 200 || writer.Body.String() != event || !c.IsAborted() {
				t.Fatalf("already started response changed: %d %s", writer.Code, writer.Body.String())
			}
		} else if writer.Code != 502 || !strings.Contains(writer.Body.String(), "AI_PROVIDER_UNAVAILABLE") || !strings.HasPrefix(writer.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("invalid upstream error: %d %s", writer.Code, writer.Body.String())
		}
	}
}
