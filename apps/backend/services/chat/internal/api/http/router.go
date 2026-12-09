package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/httpserver-go"
	"github.com/gin-gonic/gin"
)

type authContextKey struct{}

const streamHeartbeatInterval = 15 * time.Second

type Router struct {
	service   *application.Service
	readiness *readiness
}

func New(service *application.Service, runtimeToken string) http.Handler {
	transport := &Router{service: service, readiness: newReadiness()}
	transport.readiness.ready()
	router := httpserver.New("chat")
	router.GET("/healthz", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "ok"}) })
	router.GET("/livez", transport.liveness)
	router.GET("/readyz", transport.ready)

	router.POST("/internal/sessions/:sessionID/capabilities", func(c *gin.Context) {
		if runtimeToken == "" || c.GetHeader("X-Caller-Service") != "runtime" || subtle.ConstantTimeCompare([]byte(c.GetHeader("X-Internal-Token")), []byte(runtimeToken)) != 1 {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		var input struct {
			ProviderID        string                                    `json:"provider_id"`
			PluginActivations []application.ConversationPluginSelection `json:"plugin_activations"`
		}
		if err := decodeJSON(c.Request, &input); err != nil || input.ProviderID == "" {
			writeInvalidRequest(c.Writer)
			return
		}
		capabilities, err := service.ResolveTurnCapabilities(
			c.Request.Context(),
			c.Param("sessionID"),
			input.ProviderID,
			input.PluginActivations,
		)
		c.Header("Cache-Control", "no-store")
		writeResult(c.Writer, c.Request, http.StatusOK, capabilities, err)
	})

	router.POST("/internal/sessions/:sessionID/providers/:providerID", func(c *gin.Context) {
		if runtimeToken == "" || c.GetHeader("X-Caller-Service") != "runtime" || subtle.ConstantTimeCompare([]byte(c.GetHeader("X-Internal-Token")), []byte(runtimeToken)) != 1 {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		capability, err := service.ResolveStepProvider(c.Request.Context(), c.Param("sessionID"), c.Param("providerID"))
		c.Header("Cache-Control", "no-store")
		writeResult(c.Writer, c.Request, http.StatusOK, capability, err)
	})

	api := router.Group("")
	api.Use(transport.requireReady, requireAuth)
	api.GET("/feedback/:mode/:session", transport.listFeedback)
	api.PUT("/feedback/:mode/:session", transport.setFeedback)
	api.GET("/conversations", transport.listConversations)
	api.POST("/conversations", transport.createConversation)
	api.POST("/conversations/canvas", transport.createCanvasConversation)
	api.GET("/conversations/:conversationID", transport.getConversation)
	api.PATCH("/conversations/:conversationID", transport.updateConversation)
	api.DELETE("/conversations/:conversationID", transport.deleteConversation)
	api.Any("/conversations/:conversationID/*path", transport.conversationSubroute)
	api.GET("/memories", transport.listActiveMemories)
	api.GET("/memories/candidates", transport.listMemoryCandidates)
	api.PATCH("/memories/candidates/:id", transport.updateMemoryCandidate)
	api.POST("/memories/candidates/:id/approve", transport.approveMemoryCandidate)
	api.POST("/memories/candidates/:id/reject", transport.rejectMemoryCandidate)
	api.DELETE("/memories/:id", transport.deleteMemory)
	api.Any("/local-inference/*path", transport.proxyRuntime)
	return router
}

func (router *Router) liveness(c *gin.Context) {
	writer := c.Writer
	state, _ := router.readiness.current()
	status := http.StatusOK
	value := "ok"
	if state == "failed" {
		status, value = http.StatusServiceUnavailable, "failed"
	}
	writeJSON(writer, status, map[string]string{"status": value})
}

func (router *Router) ready(c *gin.Context) {
	writer, request := c.Writer, c.Request
	state, bootError := router.readiness.current()
	if state != "ready" {
		result := map[string]any{"ok": false, "boot": state, "postgres": "down"}
		if bootError != "" {
			result["error"] = bootError
		}
		writeJSON(writer, http.StatusServiceUnavailable, result)
		return
	}
	if err := router.service.Ping(request.Context()); err != nil {
		writeJSON(writer, http.StatusServiceUnavailable, map[string]any{"ok": false, "boot": "ready", "postgres": "down"})
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "boot": "ready", "postgres": "up"})
}

func (router *Router) requireReady(c *gin.Context) {
	state, _ := router.readiness.current()
	if state != "ready" {
		c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{"code": "service_starting", "message": "chat service is not ready"})
		return
	}
	c.Next()
}

func requireAuth(c *gin.Context) {
	request := c.Request
	scope := application.AuthContext{
		UserID:        strings.TrimSpace(request.Header.Get("X-Auth-User-ID")),
		TenantID:      strings.TrimSpace(request.Header.Get("X-Auth-Tenant-ID")),
		WorkspaceID:   strings.TrimSpace(request.Header.Get("X-Auth-Workspace-ID")),
		WorkspaceRole: strings.TrimSpace(request.Header.Get("X-Auth-Workspace-Role")),
	}
	if scope.UserID == "" || scope.TenantID == "" || scope.WorkspaceID == "" {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"code": "unauthorized", "message": "missing auth context"})
		return
	}
	c.Request = request.WithContext(context.WithValue(request.Context(), authContextKey{}, scope))
	c.Next()
}

func feedbackSession(c *gin.Context) application.FeedbackSession {
	return application.FeedbackSession{AuthContext: auth(c.Request), Mode: c.Param("mode"), SessionID: c.Param("session")}
}
func (router *Router) listFeedback(c *gin.Context) {
	ratings, err := router.service.ListFeedback(c.Request.Context(), feedbackSession(c))
	c.Header("Cache-Control", "no-store")
	writeResult(c.Writer, c.Request, http.StatusOK, map[string]any{"ratings": ratings}, err)
}
func (router *Router) setFeedback(c *gin.Context) {
	var body struct {
		MessageID   string                      `json:"message_id"`
		Rating      string                      `json:"rating"`
		LocalTarget *application.FeedbackTarget `json:"local_target"`
	}
	if err := decodeJSON(c.Request, &body); err != nil {
		writeInvalidRequest(c.Writer)
		return
	}
	if err := router.service.SetFeedback(c.Request.Context(), feedbackSession(c), body.MessageID, body.Rating, body.LocalTarget); err != nil {
		writeError(c.Writer, c.Request, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (router *Router) listConversations(c *gin.Context) {
	writer, request := c.Writer, c.Request
	value, err := router.service.List(request.Context(), auth(request), c.Query("cursor"))
	writeResult(writer, request, http.StatusOK, value, err)
}

func (router *Router) createConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	input, err := decodeCreateInput(request)
	if err != nil {
		writeError(writer, request, err)
		return
	}
	value, err := router.service.Create(request.Context(), auth(request), request.Header, input)
	writeResult(writer, request, http.StatusCreated, value, err)
}

func (router *Router) createCanvasConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	input, err := decodeCanvasCreateInput(request)
	if err != nil {
		writeError(writer, request, err)
		return
	}
	value, err := router.service.CreateCanvas(request.Context(), auth(request), request.Header, input)
	writeResult(writer, request, http.StatusCreated, value, err)
}

func (router *Router) getConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	value, err := router.service.Get(request.Context(), auth(request), request.Header, c.Param("conversationID"))
	writeResult(writer, request, http.StatusOK, value, err)
}

func (router *Router) updateConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	var input struct {
		Title string `json:"title"`
	}
	if err := decodeJSON(request, &input); err != nil || utf8.RuneCountInString(input.Title) < 1 || utf8.RuneCountInString(input.Title) > 200 {
		writeInvalidRequest(writer)
		return
	}
	value, err := router.service.Update(request.Context(), auth(request), c.Param("conversationID"), input.Title)
	writeResult(writer, request, http.StatusOK, value, err)
}

func (router *Router) deleteConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	err := router.service.Delete(request.Context(), auth(request), request.Header, c.Param("conversationID"))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	writer.WriteHeader(http.StatusNoContent)
}

func (router *Router) respondToInteraction(c *gin.Context, interactionID string) {
	writer, request := c.Writer, c.Request
	var body struct {
		SourceSessionID  string                                `json:"source_session_id"`
		SubjectRevision *int64                                `json:"subject_revision"`
		IdempotencyKey  string                                `json:"idempotency_key"`
		Value           *application.InteractionResponseValue `json:"value,omitempty"`
	}
	if err := decodeJSON(request, &body); err != nil || len(body.SourceSessionID) < 1 || body.SubjectRevision == nil || *body.SubjectRevision < 0 ||
		len(body.IdempotencyKey) < 1 || len(body.IdempotencyKey) > 256 || len(interactionID) < 1 || len(interactionID) > 128 ||
		(body.Value != nil && body.Value.OptionID != nil && *body.Value.OptionID == "") {
		writeInvalidRequest(writer)
		return
	}
	response, err := router.service.RespondToInteraction(
		request.Context(),
		auth(request),
		request.Header,
		c.Param("conversationID"),
		interactionID,
		application.InteractionResponseInput{
			SourceSessionID:  body.SourceSessionID,
			SubjectRevision: *body.SubjectRevision,
			IdempotencyKey:  body.IdempotencyKey,
			Value:           body.Value,
		},
	)
	writeProxyResponse(writer, request, response, err)
}

func (router *Router) forkConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	var input struct {
		MessageID string `json:"message_id"`
		RequestID string `json:"request_id"`
	}
	if err := decodeJSON(request, &input); err != nil ||
		utf8.RuneCountInString(input.MessageID) < 1 || utf8.RuneCountInString(input.MessageID) > 32 ||
		utf8.RuneCountInString(input.RequestID) < 8 || utf8.RuneCountInString(input.RequestID) > 64 {
		writeInvalidRequest(writer)
		return
	}
	value, err := router.service.Fork(
		request.Context(), auth(request), request.Header, c.Param("conversationID"), input.MessageID, input.RequestID,
	)
	writeResult(writer, request, http.StatusCreated, value, err)
}

func (router *Router) proxyConversation(c *gin.Context) {
	writer, request := c.Writer, c.Request
	suffix := c.Param("path")
	if suffix != "" && !strings.HasPrefix(suffix, "/") {
		suffix = "/" + suffix
	}
	response, err := router.service.ProxyConversation(
		request.Context(), auth(request), request.Header, request.Method, c.Param("conversationID"),
		suffix, request.URL.RawQuery, request.Body,
	)
	writeProxyResponse(writer, request, response, err)
}

func (router *Router) conversationSubroute(c *gin.Context) {
	if c.Request.Method == http.MethodPost && c.Param("path") == "/forks" {
		router.forkConversation(c)
		return
	}
	if c.Request.Method == http.MethodPost {
		parts := strings.Split(strings.TrimPrefix(c.Param("path"), "/"), "/")
		if len(parts) == 3 && parts[0] == "interactions" && parts[1] != "" && parts[2] == "responses" {
			router.respondToInteraction(c, parts[1])
			return
		}
	}
	router.proxyConversation(c)
}

func (router *Router) proxyRuntime(c *gin.Context) {
	writer, request := c.Writer, c.Request
	response, err := router.service.ProxyRuntime(request.Context(), auth(request), request.Header, request.Method, request.URL.Path, request.URL.RawQuery, request.Body)
	writeProxyResponse(writer, request, response, err)
}

func (router *Router) listActiveMemories(c *gin.Context) {
	writer, request := c.Writer, c.Request
	memories, err := router.service.ListActiveMemories(request.Context(), auth(request))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"memories": memories})
}

func (router *Router) listMemoryCandidates(c *gin.Context) {
	writer, request := c.Writer, c.Request
	candidates, err := router.service.ListMemoryCandidates(request.Context(), auth(request))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"candidates": candidates})
}

func (router *Router) approveMemoryCandidate(c *gin.Context) {
	writer, request := c.Writer, c.Request
	memory, err := router.service.ApproveMemoryCandidate(request.Context(), auth(request), c.Param("id"))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	if memory == nil {
		writeError(writer, request, application.NotFound("memory candidate not found"))
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"memory": memory})
}

func (router *Router) rejectMemoryCandidate(c *gin.Context) {
	writer, request := c.Writer, c.Request
	rejected, err := router.service.RejectMemoryCandidate(request.Context(), auth(request), c.Param("id"))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	if !rejected {
		writeError(writer, request, application.NotFound("memory candidate not found"))
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"rejected": true})
}

func (router *Router) updateMemoryCandidate(c *gin.Context) {
	writer, request := c.Writer, c.Request
	var input struct {
		Category *application.MemoryCategory `json:"category"`
		Content  *string                     `json:"content"`
	}
	if err := decodeJSON(request, &input); err != nil || (input.Category == nil && input.Content == nil) {
		writeInvalidRequest(writer)
		return
	}
	if input.Category != nil {
		switch *input.Category {
		case application.MemoryPreference, application.MemoryProfile, application.MemoryProject, application.MemoryInstruction:
		default:
			writeInvalidRequest(writer)
			return
		}
	}
	if input.Content != nil {
		content := strings.TrimSpace(*input.Content)
		if len(content) < 5 || len(content) > 500 {
			writeInvalidRequest(writer)
			return
		}
		input.Content = &content
	}
	candidate, err := router.service.UpdateMemoryCandidate(
		request.Context(), auth(request), c.Param("id"), input.Category, input.Content,
	)
	if err != nil {
		writeError(writer, request, err)
		return
	}
	if candidate == nil {
		writeError(writer, request, application.NotFound("memory candidate not found"))
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"candidate": candidate})
}

func (router *Router) deleteMemory(c *gin.Context) {
	writer, request := c.Writer, c.Request
	deleted, err := router.service.DeleteMemory(request.Context(), auth(request), c.Param("id"))
	if err != nil {
		writeError(writer, request, err)
		return
	}
	if !deleted {
		writeError(writer, request, application.NotFound("memory not found"))
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"deleted": true})
}

func decodeCreateInput(request *http.Request) (application.CreateConversationInput, error) {
	// Ordinary cloud conversations inherit the workspace plugin configuration.
	// Product resource bindings enter through dedicated trusted host endpoints
	// such as CreateCanvas; the public request must not manufacture them.
	var body struct {
		RequestID         string  `json:"request_id"`
		Title             *string `json:"title,omitempty"`
		ProviderID        *string `json:"provider_id,omitempty"`
		ReasoningEffort   *string `json:"reasoning_effort,omitempty"`
		AuthorizationMode *string `json:"authorization_mode,omitempty"`
	}
	if err := decodeJSON(request, &body); err != nil {
		return application.CreateConversationInput{}, invalidRequestError()
	}
	input := application.CreateConversationInput{
		RequestID: body.RequestID, Title: body.Title, ProviderID: body.ProviderID,
		ReasoningEffort: body.ReasoningEffort, AuthorizationMode: body.AuthorizationMode,
	}
	if err := validateCreateFields(
		input.RequestID,
		input.Title,
		input.ProviderID,
		input.ReasoningEffort,
		input.AuthorizationMode,
	); err != nil {
		return input, err
	}
	return input, nil
}

func decodeCanvasCreateInput(request *http.Request) (application.CreateCanvasConversationInput, error) {
	var input application.CreateCanvasConversationInput
	if err := decodeJSON(request, &input); err != nil {
		return input, invalidRequestError()
	}
	if err := validateCreateFields(input.RequestID, input.Title, input.ProviderID, input.ReasoningEffort, nil); err != nil {
		return input, err
	}
	for _, value := range []string{input.ProjectID, input.CanvasID} {
		if length := utf8.RuneCountInString(value); length < 1 || length > 36 {
			return input, invalidRequestError()
		}
	}
	return input, nil
}

func validateCreateFields(requestID string, title, providerID, reasoningEffort, authorizationMode *string) error {
	if length := utf8.RuneCountInString(requestID); length < 8 || length > 64 {
		return invalidRequestError()
	}
	for _, field := range []struct {
		value *string
		max   int
		min   int
	}{{title, 200, 1}, {providerID, 32, 0}} {
		if field.value != nil {
			length := utf8.RuneCountInString(*field.value)
			if length < field.min || length > field.max {
				return invalidRequestError()
			}
		}
	}
	if reasoningEffort != nil {
		allowed := map[string]bool{"none": true, "minimal": true, "low": true, "medium": true, "high": true, "xhigh": true, "max": true}
		if !allowed[*reasoningEffort] {
			return invalidRequestError()
		}
	}
	if authorizationMode != nil {
		allowed := map[string]bool{"ask-for-approval": true, "risk-based-approval": true, "full-access": true}
		if !allowed[*authorizationMode] {
			return invalidRequestError()
		}
	}
	return nil
}

func decodeJSON(request *http.Request, target any) error {
	decoder := json.NewDecoder(request.Body)
	decoder.UseNumber()
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("request body must contain one JSON value")
	}
	return nil
}

func invalidRequestError() error {
	return &application.Error{Status: http.StatusBadRequest, Code: "invalid_request", Message: "request validation failed"}
}

func writeInvalidRequest(writer http.ResponseWriter) { writeError(writer, nil, invalidRequestError()) }

func auth(request *http.Request) application.AuthContext {
	return request.Context().Value(authContextKey{}).(application.AuthContext)
}

func writeResult(writer http.ResponseWriter, request *http.Request, status int, value any, err error) {
	if err != nil {
		writeError(writer, request, err)
		return
	}
	writeJSON(writer, status, value)
}

func writeError(writer http.ResponseWriter, request *http.Request, err error) {
	var runtimeError *application.RuntimeResponseError
	if errors.As(err, &runtimeError) {
		writeUpstream(writer, runtimeError.Response)
		return
	}
	var applicationError *application.Error
	if errors.As(err, &applicationError) {
		writeJSON(writer, applicationError.Status, map[string]string{"code": applicationError.Code, "message": applicationError.Message})
		return
	}
	if request != nil {
		slog.ErrorContext(request.Context(), "chat request failed", "error", err, "method", request.Method, "path", request.URL.Path)
	}
	writeJSON(writer, http.StatusInternalServerError, map[string]string{"code": "internal_error", "message": "internal server error"})
}

func writeProxyResponse(writer http.ResponseWriter, request *http.Request, response *http.Response, err error) {
	if err != nil {
		writeError(writer, request, err)
		return
	}
	writeUpstream(writer, response)
}

func writeUpstream(writer http.ResponseWriter, response *http.Response) {
	if response.Body != nil {
		defer response.Body.Close()
	}
	for name, values := range response.Header {
		for _, value := range values {
			writer.Header().Add(name, value)
		}
	}
	writer.WriteHeader(response.StatusCode)
	if response.Body == nil {
		return
	}
	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if mediaType == "text/event-stream" || mediaType == "application/x-ndjson" {
		copyStreaming(writer, response.Body, mediaType, streamHeartbeatInterval)
		return
	}
	_, _ = io.Copy(writer, response.Body)
}

type streamRead struct {
	data     []byte
	err      error
	consumed chan struct{}
}

type flushingWriter struct {
	writer     io.Writer
	controller *http.ResponseController
}

func (w flushingWriter) Write(data []byte) (int, error) {
	n, err := w.writer.Write(data)
	if err == nil {
		err = w.controller.Flush()
	}
	return n, err
}

func copyStreaming(writer http.ResponseWriter, body io.Reader, mediaType string, heartbeatInterval time.Duration) {
	if mediaType == "application/x-ndjson" {
		// Runtime owns NDJSON framing and heartbeats. An HTTP read can end anywhere in a record.
		_, _ = io.Copy(flushingWriter{writer, http.NewResponseController(writer)}, body)
		return
	}
	reads := make(chan streamRead)
	done := make(chan struct{})
	defer close(done)
	go func() {
		buffer := make([]byte, 32*1024)
		for {
			read, readErr := body.Read(buffer)
			result := streamRead{data: buffer[:read], err: readErr, consumed: make(chan struct{})}
			select {
			case reads <- result:
			case <-done:
				return
			}
			if read > 0 {
				select {
				case <-result.consumed:
				case <-done:
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()

	// Preserve up to three trailing bytes so a split CRLF event delimiter is recognized.
	eventTail := ""
	betweenEvents := true
	heartbeat := []byte(": ping\n\n")
	timer := time.NewTimer(heartbeatInterval)
	defer timer.Stop()
	controller := http.NewResponseController(writer)
	for {
		select {
		case result := <-reads:
			if len(result.data) > 0 {
				if _, err := writer.Write(result.data); err != nil {
					close(result.consumed)
					return
				}
				data := result.data
				if len(data) >= 3 {
					eventTail = string(data[len(data)-3:])
				} else {
					eventTail += string(data)
					if len(eventTail) > 3 {
						eventTail = eventTail[len(eventTail)-3:]
					}
				}
				betweenEvents = strings.HasSuffix(eventTail, "\n\n") || strings.HasSuffix(eventTail, "\n\r\n")
				close(result.consumed)
				_ = controller.Flush()
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(heartbeatInterval)
			}
			if result.err != nil {
				return
			}
		case <-timer.C:
			if betweenEvents {
				if _, err := writer.Write(heartbeat); err != nil {
					return
				}
				_ = controller.Flush()
			}
			timer.Reset(heartbeatInterval)
		}
	}
}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	_ = json.NewEncoder(writer).Encode(value)
}
