package httpapi

import (
	"encoding/json"
	"net/http"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/gin-gonic/gin"
)

func providerJSON(value application.ProviderPublic) gin.H {
	p := value.Provider
	result := gin.H{
		"id": p.ID, "user_id": p.UserID, "workspace_id": p.WorkspaceID, "tenant_id": p.TenantID,
		"model": p.Model, "provider_kind": p.Kind, "base_url": p.BaseURL,
		"api_key_masked": value.APIKeyMasked, "pricing": value.Pricing,
		"supports_image_input": p.SupportsImageInput, "is_default": p.IsDefault, "is_enabled": p.IsEnabled,
		"created_at": p.CreatedAt.UTC().Format(timeLayout), "updated_at": p.UpdatedAt.UTC().Format(timeLayout),
	}
	if p.ResponsesDialect != nil {
		result["responses_dialect"] = *p.ResponsesDialect
	} else {
		result["responses_dialect"] = nil
	}
	result["context_window_k"] = tokenK(p.ContextWindow)
	result["max_output_tokens_k"] = tokenK(p.MaxOutputTokens)
	return result
}

const timeLayout = "2006-01-02T15:04:05.999999Z"

func tokenK(value *int) any {
	if value == nil {
		return nil
	}
	return float32(*value) / 1024
}
func tokens(value *float32) *int {
	if value == nil {
		return nil
	}
	converted := int(*value * 1024)
	return &converted
}

func (h *Handler) listProviders(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err == nil {
		err = application.RequireWorkspaceAdmin(actor)
	}
	if err != nil {
		writeError(c, err)
		return
	}
	values, err := h.Providers.List(c.Request.Context(), actor)
	if err != nil {
		writeError(c, err)
		return
	}
	result := make([]gin.H, 0, len(values))
	for _, value := range values {
		result = append(result, providerJSON(value))
	}
	c.JSON(http.StatusOK, result)
}
func (h *Handler) getProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err == nil {
		err = application.RequireWorkspaceAdmin(actor)
	}
	if err != nil {
		writeError(c, err)
		return
	}
	value, err := h.Providers.Get(c.Request.Context(), c.Param("providerID"), actor.WorkspaceID, actor.TenantID)
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, providerJSON(value))
}

func (h *Handler) createProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	var body struct {
		Model              string         `json:"model"`
		ProviderKind       *string        `json:"provider_kind"`
		ResponsesDialect   *string        `json:"responses_dialect"`
		BaseURL            string         `json:"base_url"`
		APIKey             string         `json:"api_key"`
		Pricing            map[string]any `json:"pricing"`
		ContextWindowK     *float32       `json:"context_window_k"`
		MaxOutputTokensK   *float32       `json:"max_output_tokens_k"`
		SupportsImageInput *bool          `json:"supports_image_input"`
		IsDefault          *bool          `json:"is_default"`
		IsEnabled          *bool          `json:"is_enabled"`
	}
	if err = json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)).Decode(&body); err != nil {
		writeError(c, application.BadRequest(err.Error()))
		return
	}
	kind := "chat"
	if body.ProviderKind != nil {
		kind = *body.ProviderKind
	}
	enabled := true
	if body.IsEnabled != nil {
		enabled = *body.IsEnabled
	}
	supports, isDefault := false, false
	if body.SupportsImageInput != nil {
		supports = *body.SupportsImageInput
	}
	if body.IsDefault != nil {
		isDefault = *body.IsDefault
	}
	value, err := h.Providers.Create(c.Request.Context(), actor, application.CreateProvider{Model: body.Model, Kind: kind, ResponsesDialect: body.ResponsesDialect, BaseURL: body.BaseURL, APIKey: body.APIKey, Pricing: body.Pricing, ContextWindow: tokens(body.ContextWindowK), MaxOutputTokens: tokens(body.MaxOutputTokensK), SupportsImageInput: supports, IsDefault: isDefault, IsEnabled: enabled})
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusCreated, providerJSON(value))
}
func (h *Handler) updateProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	current, err := h.Providers.Get(c.Request.Context(), c.Param("providerID"), actor.WorkspaceID, actor.TenantID)
	if err != nil {
		writeError(c, err)
		return
	}
	var raw map[string]json.RawMessage
	if err = json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)).Decode(&raw); err != nil {
		writeError(c, application.BadRequest(err.Error()))
		return
	}
	p := &current.Provider
	decode := func(name string, target any) {
		if value, ok := raw[name]; ok {
			_ = json.Unmarshal(value, target)
		}
	}
	decode("model", &p.Model)
	decode("base_url", &p.BaseURL)
	decode("provider_kind", &p.Kind)
	decode("responses_dialect", &p.ResponsesDialect)
	decode("pricing", &current.Pricing)
	decode("supports_image_input", &p.SupportsImageInput)
	decode("is_default", &p.IsDefault)
	decode("is_enabled", &p.IsEnabled)
	if value, ok := raw["context_window_k"]; ok {
		var k *float32
		if json.Unmarshal(value, &k) == nil {
			p.ContextWindow = tokens(k)
		}
	}
	if value, ok := raw["max_output_tokens_k"]; ok {
		var k *float32
		if json.Unmarshal(value, &k) == nil {
			p.MaxOutputTokens = tokens(k)
		}
	}
	var apiKey *string
	if value, ok := raw["api_key"]; ok {
		_ = json.Unmarshal(value, &apiKey)
	}
	updated, err := h.Providers.Update(c.Request.Context(), actor, current, apiKey)
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, providerJSON(updated))
}
func (h *Handler) deleteProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err == nil {
		err = h.Providers.Delete(c.Request.Context(), actor, c.Param("providerID"))
	}
	if err != nil {
		writeError(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}
func (h *Handler) bulkDeleteProviders(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if err = c.ShouldBindJSON(&body); err != nil {
		writeError(c, application.BadRequest(err.Error()))
		return
	}
	deleted, err := h.Providers.BulkDelete(c.Request.Context(), actor, body.IDs)
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"deleted": deleted})
}
func (h *Handler) setDefaultProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	value, err := h.Providers.SetDefault(c.Request.Context(), actor, c.Param("providerID"))
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, providerJSON(value))
}
func (h *Handler) testProvider(c *gin.Context) {
	actor, err := application.ActorFromRequest(c.Request)
	if err != nil {
		writeError(c, err)
		return
	}
	var body struct {
		BaseURL *string `json:"base_url"`
		APIKey  *string `json:"api_key"`
		Model   *string `json:"model"`
	}
	if err = c.ShouldBindJSON(&body); err != nil {
		writeError(c, application.BadRequest(err.Error()))
		return
	}
	result, err := h.Providers.Test(c.Request.Context(), actor, c.Param("providerID"), application.TestProviderInput{BaseURL: body.BaseURL, APIKey: body.APIKey, Model: body.Model})
	if err != nil {
		writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": result.OK, "latency_ms": result.LatencyMS, "sample": result.Sample, "error": result.Error})
}
