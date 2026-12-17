package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/example/monorepo/httpserver-go"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type Authenticator func(caller, token string) bool
type Handler struct {
	Service      *application.Service
	Providers    application.ProviderService
	Ready        func(*http.Request) error
	Authenticate Authenticator
}

func New(service *application.Service, providers application.ProviderService, ready func(*http.Request) error, authenticate Authenticator) http.Handler {
	h := &Handler{Service: service, Providers: providers, Ready: ready, Authenticate: authenticate}
	r := httpserver.New("ai-gateway")
	r.GET("/livez", func(c *gin.Context) { c.JSON(200, gin.H{"status": "ok"}) })
	r.GET("/readyz", h.ready)
	r.GET("/healthz", h.ready)
	management := r.Group("")
	management.Use(h.managementAuth)
	management.GET("/models/:providerID", h.modelConfig)
	management.POST("/models/:providerID/responses", h.statelessResponses)
	management.GET("/providers", h.listProviders)
	management.POST("/providers", h.createProvider)
	management.GET("/providers/:providerID", h.getProvider)
	management.PATCH("/providers/:providerID", h.updateProvider)
	management.DELETE("/providers/:providerID", h.deleteProvider)
	management.POST("/providers/bulk-delete", h.bulkDeleteProviders)
	management.POST("/providers/:providerID/set-default", h.setDefaultProvider)
	management.POST("/providers/:providerID/test", h.testProvider)
	management.GET("/quotas/users/:userID", h.getBalance)
	management.PUT("/quotas/users/:userID", h.putLimit)
	internal := r.Group("")
	internal.Use(h.auth)
	internal.POST("/v1/responses", h.responses)
	internal.POST("/v1/embeddings", h.embeddings)
	internal.POST("/v1/embeddings/multimodal", h.embeddings)
	internal.POST("/v1/rerank", h.rerank)
	internal.POST("/v1/images/generations", h.media)
	internal.POST("/v1/contents/generations/tasks", h.media)
	internal.GET("/v1/contents/generations/tasks/:taskID", h.media)
	internal.DELETE("/v1/contents/generations/tasks/:taskID", h.media)
	return r
}
func (h *Handler) managementAuth(c *gin.Context) {
	if h.Authenticate == nil || !h.Authenticate("gateway", c.GetHeader("X-Internal-Token")) || c.GetHeader("X-Caller-Service") != "gateway" {
		c.AbortWithStatusJSON(401, gin.H{"code": "GATEWAY_AUTHENTICATION_FAILED", "message": "edge gateway authentication failed"})
		return
	}
	c.Next()
}
func (h *Handler) auth(c *gin.Context) {
	if strings.HasPrefix(c.GetHeader("Authorization"), "Bearer v1.") {
		c.Next()
		return
	}
	caller, token := c.GetHeader("X-Caller-Service"), c.GetHeader("X-Internal-Token")
	if h.Authenticate == nil || !h.Authenticate(caller, token) {
		c.AbortWithStatusJSON(401, gin.H{"code": "CALLER_AUTHENTICATION_FAILED", "message": "internal caller authentication failed"})
		return
	}
	c.Set("caller", caller)
	c.Next()
}
func (h *Handler) ready(c *gin.Context) {
	if h.Ready != nil {
		if err := h.Ready(c.Request); err != nil {
			c.JSON(503, gin.H{"status": "degraded"})
			return
		}
	}
	c.JSON(200, gin.H{"status": "ok"})
}
func (h *Handler) responses(c *gin.Context) {
	body, err := readRequestBody(c)
	if err != nil {
		writeError(c, err)
		return
	}
	grant, provider, err := h.invocation(c)
	if err != nil {
		writeError(c, err)
		return
	}
	estimated := estimatedTokens(c, body, provider.MaxOutputTokens)
	idempotencyKey, operationID, attemptID := operationIdentifiers(c)
	flusher, _ := c.Writer.(http.Flusher)
	result, err := h.Service.ProxyResponses(application.ProxyInput{ExpectedBinding: grant.Binding, ReserveInput: application.ReserveInput{IdempotencyKey: idempotencyKey, OperationID: operationID, AttemptID: attemptID, UserID: grant.UserID, TenantID: grant.TenantID, WorkspaceID: grant.WorkspaceID, ProductKey: grant.ProductKey, ProviderID: provider.ID, CallKind: "responses", EstimatedTokens: estimated}, Body: body, RequestHeader: c.Request.Header, Downstream: c.Writer, Flush: func() {
		if flusher != nil {
			flusher.Flush()
		}
	}, StartResponse: func(status int, headers http.Header) {
		copyResponseHeaders(c.Writer.Header(), headers)
		c.Status(status)
	}, Context: c.Request.Context()})
	if err != nil {
		finishProxyError(c, err, result.Balance)
	}
}

func (h *Handler) embeddings(c *gin.Context) {
	body, err := readRequestBody(c)
	if err != nil {
		writeError(c, err)
		return
	}
	grant, provider, err := h.invocation(c)
	if err != nil {
		writeError(c, err)
		return
	}
	idempotencyKey, operationID, attemptID := operationIdentifiers(c)
	path := strings.TrimPrefix(c.Request.URL.Path, "/v1")
	result, err := h.Service.ProxyEmbeddings(application.ProxyInput{
		ReserveInput: application.ReserveInput{
			IdempotencyKey:  idempotencyKey,
			OperationID:     operationID,
			AttemptID:       attemptID,
			UserID:          grant.UserID,
			TenantID:        grant.TenantID,
			WorkspaceID:     grant.WorkspaceID,
			ProductKey:      grant.ProductKey,
			ProviderID:      provider.ID,
			CallKind:        "embeddings",
			EstimatedTokens: estimatedTokens(c, body, nil),
		},
		Body:          body,
		RequestHeader: c.Request.Header,
		Downstream:    c.Writer,
		StartResponse: func(status int, headers http.Header) {
			copyResponseHeaders(c.Writer.Header(), headers)
			c.Status(status)
		},
		Context: c.Request.Context(),
	}, path)
	if err != nil {
		finishProxyError(c, err, result.Balance)
	}
}

func (h *Handler) rerank(c *gin.Context) {
	body, err := readRequestBody(c)
	if err != nil {
		writeError(c, err)
		return
	}
	grant, provider, err := h.invocation(c)
	if err != nil {
		writeError(c, err)
		return
	}
	idempotencyKey, operationID, attemptID := operationIdentifiers(c)
	result, err := h.Service.ProxyRerank(application.ProxyInput{
		ReserveInput: application.ReserveInput{
			IdempotencyKey: idempotencyKey, OperationID: operationID, AttemptID: attemptID,
			UserID: grant.UserID, TenantID: grant.TenantID, WorkspaceID: grant.WorkspaceID,
			ProductKey: grant.ProductKey, ProviderID: provider.ID, CallKind: "rerank",
			EstimatedTokens: estimatedTokens(c, body, nil),
		},
		Body: body, RequestHeader: c.Request.Header, Downstream: c.Writer,
		StartResponse: func(status int, headers http.Header) {
			copyResponseHeaders(c.Writer.Header(), headers)
			c.Status(status)
		},
		Context: c.Request.Context(),
	})
	if err != nil {
		finishProxyError(c, err, result.Balance)
	}
}

func (h *Handler) media(c *gin.Context) {
	body, err := readRequestBody(c)
	if err != nil {
		writeError(c, err)
		return
	}
	grant, provider, err := h.invocation(c)
	if err != nil {
		writeError(c, err)
		return
	}
	path := strings.TrimPrefix(c.Request.URL.Path, "/v1")
	if c.Request.URL.RawQuery != "" {
		path += "?" + c.Request.URL.RawQuery
	}
	expectedKind := "video"
	if strings.HasPrefix(path, "/images/") {
		expectedKind = "image"
	}
	if grant.MediaTaskManagement && (expectedKind != "video" || c.Request.Method == http.MethodPost) {
		writeError(c, application.Forbidden("media task management grant cannot create provider calls"))
		return
	}
	result, err := h.Service.ProxyMedia(application.MediaProxyInput{
		Context:       c.Request.Context(),
		ProviderID:    provider.ID,
		TenantID:      grant.TenantID,
		WorkspaceID:   grant.WorkspaceID,
		ExpectedKind:  expectedKind,
		Path:          path,
		Method:        c.Request.Method,
		Body:          body,
		RequestHeader: c.Request.Header,
		Downstream:    c.Writer,
		StartResponse: func(status int, headers http.Header) {
			copyResponseHeaders(c.Writer.Header(), headers)
			c.Status(status)
		},
	})
	if err != nil && result.Status == 0 {
		writeError(c, err)
	}
}

func readRequestBody(c *gin.Context) ([]byte, error) {
	if c.Request.Body == nil {
		return nil, nil
	}
	return io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 32<<20))
}

func operationIdentifiers(c *gin.Context) (string, string, string) {
	idempotencyKey := c.GetHeader("Idempotency-Key")
	if idempotencyKey == "" {
		idempotencyKey = uuid.NewString()
	}
	operationID := c.GetHeader("X-Operation-ID")
	if operationID == "" {
		operationID = uuid.NewString()
	}
	attemptID := c.GetHeader("X-Attempt-ID")
	if attemptID == "" {
		attemptID = uuid.NewString()
	}
	return idempotencyKey, operationID, attemptID
}

func estimatedTokens(c *gin.Context, body []byte, maxOutput *int) int64 {
	estimated, _ := strconv.ParseInt(c.GetHeader("X-Estimated-Tokens"), 10, 64)
	if estimated <= 0 {
		estimated = estimateTokens(body, maxOutput)
	}
	return estimated
}

func (h *Handler) invocation(c *gin.Context) (domain.InvocationGrant, domain.Provider, error) {
	token := strings.TrimSpace(strings.TrimPrefix(c.GetHeader("Authorization"), "Bearer "))
	if token == "" {
		return domain.InvocationGrant{}, domain.Provider{}, application.Forbidden("AI Gateway invocation grant is required")
	}
	return h.Providers.ResolveGrant(c.Request.Context(), token, time.Now().UTC())
}
func estimateTokens(body []byte, maxOutput *int) int64 {
	estimate := int64(len(body)/4 + 1)
	var value struct {
		MaxOutputTokens int64 `json:"max_output_tokens"`
	}
	if json.Unmarshal(body, &value) == nil && value.MaxOutputTokens > 0 {
		estimate += value.MaxOutputTokens
	} else if maxOutput != nil {
		estimate += int64(*maxOutput)
	}
	if estimate < 1 {
		return 1
	}
	return estimate
}
func (h *Handler) getBalance(c *gin.Context) {
	actor, err := actor(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	if actor.UserID != c.Param("userID") && !actor.IsSuperAdmin() {
		writeError(c, application.Forbidden("only the user or super_admin may read quota"))
		return
	}
	value, err := h.Service.Balance(c.Request.Context(), c.Param("userID"))
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(200, value)
}
func (h *Handler) putLimit(c *gin.Context) {
	actor, err := actor(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	if !actor.IsSuperAdmin() {
		writeError(c, application.Forbidden("super_admin role required"))
		return
	}
	var input struct {
		LimitTokens int64 `json:"limitTokens"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.LimitTokens < 0 {
		c.JSON(400, gin.H{"code": "INVALID_QUOTA_LIMIT", "message": "limitTokens must not be negative"})
		return
	}
	value, err := h.Service.SetUserLimit(c.Request.Context(), c.Param("userID"), input.LimitTokens)
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(200, value)
}
func copyResponseHeaders(target, source http.Header) {
	for name, values := range source {
		if name == "Connection" || name == "Transfer-Encoding" || name == "Content-Length" {
			continue
		}
		for _, value := range values {
			target.Add(name, value)
		}
	}
}
func writeError(c *gin.Context, err error) {
	writeErrorWithBalance(c, err, nil)
}

func finishProxyError(c *gin.Context, err error, balance domain.Balance) {
	if c.Writer.Written() {
		// The downstream parser must see a truncated stream, never a synthetic success or appended JSON.
		slog.WarnContext(c.Request.Context(), "provider stream interrupted", "error", err)
		c.Abort()
		return
	}
	c.Writer.Header().Del("Content-Type")
	c.Writer.Header().Del("Content-Encoding")
	writeProxyError(c, err, balance)
}

func writeProxyError(c *gin.Context, err error, balance domain.Balance) {
	writeErrorWithBalance(c, err, &balance)
}

func writeErrorWithBalance(c *gin.Context, err error, balance *domain.Balance) {
	var appErr *application.Error
	if errors.As(err, &appErr) {
		c.JSON(appErr.Status, gin.H{"code": appErr.Code, "message": appErr.Message, "details": appErr.Details})
		return
	}
	switch {
	case errors.Is(err, domain.ErrQuotaExceeded):
		message := "当前可用 AI token 额度不足以预留本次请求。"
		if balance != nil && balance.UsedTokens >= balance.LimitTokens {
			message = "你的本月 AI token 额度已用完，请联系管理员调整额度。"
		}
		c.JSON(429, gin.H{"code": "USER_TOKEN_QUOTA_EXCEEDED", "message": message, "balance": balance})
	case errors.Is(err, domain.ErrQuotaMissing):
		c.JSON(503, gin.H{"code": "USER_TOKEN_QUOTA_UNAVAILABLE", "message": "暂时无法获取 AI token 额度，请稍后重试"})
	case errors.Is(err, domain.ErrInvalidAttempt):
		c.JSON(409, gin.H{"code": "LLM_ATTEMPT_CONFLICT", "message": "重复或无效的模型调用"})
	default:
		slog.Error("AI Gateway request failed", "error", err)
		c.JSON(502, gin.H{"code": "AI_PROVIDER_UNAVAILABLE", "message": "模型服务暂时不可用，请稍后重试"})
	}
}
