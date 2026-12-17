package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func (router *Router) submitInteraction(
	ctx context.Context,
	scope application.AuthContext,
	headers http.Header,
	conversationID string,
	interactionID string,
	input application.InteractionResponseInput,
) (*http.Response, error) {
	binding, _, err := router.service.AuthorizeSession(ctx, scope, conversationID, false)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	return router.host.Runtime.Do(ctx, sessionhost.RuntimeRequest{
		Method:              http.MethodPost,
		Path:                binding.RuntimePath("/interactions/" + url.PathEscape(interactionID) + "/responses"),
		Headers:             headers,
		Body:                bytes.NewReader(body),
		AuthenticatedUserID: scope.UserID,
	})
}

func (router *Router) forwardConversation(ctx context.Context, scope application.AuthContext, headers http.Header, method, conversationID, suffix, rawQuery string, body io.Reader) (*http.Response, error) {
	if isInteractionResponseSuffix(suffix) {
		return nil, application.BadRequest("Interaction responses require the structured response endpoint")
	}
	start := suffix == "/stream" && method == http.MethodPost
	binding, memories, err := router.service.AuthorizeSession(ctx, scope, conversationID, start)
	if err != nil {
		return nil, err
	}
	projected, err := router.host.Forward(ctx, scope, binding, headers, method, suffix, rawQuery, body, memories)
	if err != nil {
		return nil, err
	}
	if start {
		if started := projected.Header.Get("X-Agent-Run-Started-At"); started != "" {
			projected.Header.Del("X-Agent-Run-Started-At")
			at, err := time.Parse(time.RFC3339Nano, started)
			if err == nil && projected.StatusCode == http.StatusOK {
				err = router.service.RecordAdmission(ctx, scope, binding.ID, at)
			}
			if err != nil {
				slog.ErrorContext(ctx, "conversation activity persistence failed", "conversation_id", binding.ID, "error", err)
			}
		}
	}
	return projected, nil
}

func isInteractionResponseSuffix(suffix string) bool {
	return strings.HasPrefix(suffix, "/interactions/")
}
