package openapi

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/example/monorepo/canvas/internal/application/assistant"
	"github.com/example/monorepo/canvas/internal/application/projectaccess"
	"github.com/example/monorepo/canvas/internal/application/requestcontext"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func RegisterAssistant(mux *http.ServeMux, s assistant.Service, runtimeToken string) {
	handle := func(route string, internal bool) {
		mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			var scope sessionhost.AuthContext
			if internal {
				if runtimeToken == "" || r.Header.Get("X-Caller-Service") != "runtime" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Internal-Token")), []byte(runtimeToken)) != 1 {
					w.WriteHeader(401)
					return
				}
				scope.UserID = r.Header.Get("X-Authenticated-User-ID")
			} else {
				metadata, err := metadataFromRequest(r, "CanvasAssistant")
				if err != nil || metadata.WorkspaceID == "" {
					w.WriteHeader(401)
					return
				}
				scope = sessionhost.AuthContext{TenantID: metadata.TenantID, UserID: metadata.UserID, WorkspaceID: metadata.WorkspaceID, WorkspaceRole: metadata.WorkspaceRole}
				r = r.WithContext(requestcontext.WithMetadata(r.Context(), metadata))
			}
			value, err := assistantRequest(s, r, scope, internal)
			if err != nil {
				var upstream *sessionhost.RuntimeResponseError
				var problem *sessionhost.Error
				switch {
				case errors.As(err, &upstream):
					sessionhost.WriteUpstream(w, upstream.Response)
					return
				case errors.As(err, &problem):
				case errors.Is(err, assistant.ErrMissing), errors.Is(err, projectaccess.ErrForbidden), errors.Is(err, projectaccess.ErrProjectNotFound):
					problem = &sessionhost.Error{Status: 404, Code: "not_found", Message: "Canvas assistant unavailable"}
				default:
					problem = &sessionhost.Error{Status: 500, Code: "internal_error", Message: "Canvas assistant request failed"}
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(problem.Status)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": problem.Code, "message": problem.Message})
				return
			}
			if upstream, ok := value.(*http.Response); ok {

				sessionhost.WriteUpstream(w, upstream)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(value)
		})
	}
	handle("GET /projects/{projectId}/canvases/{canvasId}/assistant", false)
	handle("POST /projects/{projectId}/canvases/{canvasId}/assistant", false)
	handle("POST /internal/sessions/{id}/providers/{provider}", true)
	handle("POST /internal/sessions/{id}/capabilities", true)
	for _, route := range assistantRoutes {
		handle(route, false)
	}
}

func assistantRequest(s assistant.Service, r *http.Request, scope sessionhost.AuthContext, internal bool) (any, error) {
	ctx := r.Context()
	id := r.PathValue("id")
	if id == "" {
		var start *assistant.Start
		if r.Method == http.MethodPost {
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			if dec.Decode(&start) != nil || start == nil || dec.Decode(new(any)) != io.EOF {
				return nil, sessionhost.BadRequest("invalid start request")
			}
		}
		return s.Binding(ctx, scope, r.PathValue("projectId"), r.PathValue("canvasId"), start)
	}
	scope, b, err := s.Authorize(ctx, id, scope, internal, r.Method != http.MethodGet)
	if err != nil {
		return nil, err
	}
	if internal {
		if provider := r.PathValue("provider"); provider != "" {
			return s.Host.Capabilities.ResolveProvider(ctx, scope, &provider)
		}
		var input struct {
			ProviderID string `json:"provider_id"`
		}
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if dec.Decode(&input) != nil || input.ProviderID == "" {
			return nil, sessionhost.BadRequest("provider required")
		}
		return s.Host.Capabilities.ResolveTurn(ctx, scope, &input.ProviderID, b.Selections)
	}
	suffix := strings.TrimPrefix(r.URL.Path, "/conversations/"+id)
	if suffix == "" {
		response, err := s.Host.Runtime.Do(ctx, sessionhost.RuntimeRequest{Method: http.MethodGet, Path: b.RuntimePath(""), Headers: r.Header, AuthenticatedUserID: scope.UserID})
		if err != nil {
			return nil, err
		}
		detail, err := sessionhost.RequireRuntimeJSON(response)
		if err != nil {
			return nil, err
		}
		projected := sessionhost.ProjectRuntimeValue(b, detail).(map[string]any)

		if _, ok := projected["title"].(string); !ok {
			projected["title"] = ""
		}
		return projected, nil
	}
	return s.Host.Forward(ctx, scope, b, r.Header, r.Method, suffix, r.URL.RawQuery, r.Body, nil)
}

var assistantRoutes = []string{
	"GET /conversations/{id}",
	"POST /conversations/{id}/agents/runs/{run_id}/cancel",
	"GET /conversations/{id}/agents/runs/{run_id}/inputs",
	"POST /conversations/{id}/agents/runs/{run_id}/inputs",
	"GET /conversations/{id}/agents/runs/{run_id}/inputs/{client_message_id}",
	"GET /conversations/{id}/agents/runs/{run_id}/trace",
	"GET /conversations/{id}/agents/stream",
	"POST /conversations/{id}/attachments/complete",
	"POST /conversations/{id}/attachments/prepare",
	"PATCH /conversations/{id}/authorization-mode",
	"GET /conversations/{id}/context",
	"GET /conversations/{id}/files/{file_id}",
	"GET /conversations/{id}/files/{file_id}/content",
	"PATCH /conversations/{id}/files/{file_id}/content",
	"POST /conversations/{id}/files/{file_id}/delivery",
	"GET /conversations/{id}/history",
	"POST /conversations/{id}/history/select",
	"POST /conversations/{id}/interactions/{interaction_id}/responses",
	"POST /conversations/{id}/mcp-apps/call",
	"PATCH /conversations/{id}/model",
	"GET /conversations/{id}/stream",
	"POST /conversations/{id}/stream",
}
