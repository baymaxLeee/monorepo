package httpapi

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"go.opentelemetry.io/otel/trace"
)

func modelActor(c *gin.Context) (application.Actor, bool) {
	actor, err := application.ActorFromRequest(c.Request)
	if err == nil && (actor.WorkspaceID == "" || actor.TenantID == "") {
		err = application.Forbidden("workspace required")
	}
	if err != nil {
		writeError(c, err)
		return actor, false
	}
	c.Header("Cache-Control", "no-store")
	return actor, true
}

func (h *Handler) modelConfig(c *gin.Context) {
	actor, ok := modelActor(c)
	if !ok {
		return
	}
	provider, err := h.Service.Repository.Get(c.Request.Context(), c.Param("providerID"), actor.WorkspaceID, actor.TenantID)
	if err != nil {
		writeError(c, application.NotFound("model unavailable"))
		return
	}
	config, err := application.PublicModel(provider)
	if err != nil {
		writeError(c, err)
		return
	}
	c.Header("ETag", `"`+config.Binding+`"`)
	c.JSON(http.StatusOK, config)
}

type responseStream struct {
	mu       sync.Mutex
	writer   gin.ResponseWriter
	stop     chan struct{}
	finished chan struct{}
}

func (s *responseStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writer.Header().Set("Content-Type", "text/event-stream")
	n, err := s.writer.Write(p)
	if err == nil {
		s.writer.Flush()
	}
	return n, err
}
func (s *responseStream) start() {
	s.stop = make(chan struct{})
	s.finished = make(chan struct{})
	go func() {
		defer close(s.finished)
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-ticker.C:
				if _, err := s.Write([]byte(": keep-alive\n\n")); err != nil {
					return
				}
			}
		}
	}()
}
func (s *responseStream) close() {
	if s.stop != nil {
		close(s.stop)
		<-s.finished
	}
}

func (h *Handler) statelessResponses(c *gin.Context) {
	actor, ok := modelActor(c)
	if !ok {
		return
	}
	tag := c.GetHeader("If-Match")
	if len(tag) != 66 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		writeError(c, application.BadRequest("model binding required"))
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, application.ModelRequestMaxBytes))
	if err != nil {
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			c.Status(http.StatusRequestEntityTooLarge)
		} else {
			writeError(c, application.BadRequest("invalid request"))
		}
		return
	}
	stream := &responseStream{writer: c.Writer}
	span := trace.SpanFromContext(c.Request.Context())
	id := uuid.NewString()
	result, err := h.Service.ProxyResponses(application.ProxyInput{
		Context: c.Request.Context(), Body: body, ExpectedBinding: strings.Trim(tag, "\""), Stateless: true,
		ReserveInput: application.ReserveInput{UserID: actor.UserID, WorkspaceID: actor.WorkspaceID, TenantID: actor.TenantID, ProductKey: "local", ProviderID: c.Param("providerID"), CallKind: "responses", IdempotencyKey: id, AttemptID: id, OperationID: id, EstimatedTokens: estimateTokens(body, nil)},
		Downstream:   stream,
		OnCapture: func() {
			stream.start()
			span.AddEvent("model.request")
		},
		StartResponse: func(int, http.Header) { span.AddEvent("model.headers") },
		OnFirstOutput: func() { span.AddEvent("model.first_output") },
		OnFirstText:   func() { span.AddEvent("model.first_text") },
	})
	stream.close()
	if err != nil && !c.Writer.Written() {
		writeProxyError(c, err, result.Balance)
	}
	// An error after headers closes the stream without a completion event. The SDK reports interruption.
}
