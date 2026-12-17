package sessionhost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
)

type traceKey struct{}

// WithTrace keeps only the product request trace. Identity is supplied by the authorized operation.
func WithTrace(ctx context.Context, headers http.Header) context.Context {
	trace := make(http.Header)
	for _, key := range forwardedHeaders {
		if value := headers.Get(key); value != "" {
			trace.Set(key, value)
		}
	}
	return context.WithValue(ctx, traceKey{}, trace)
}

func headersFor(ctx context.Context) http.Header {
	trace, _ := ctx.Value(traceKey{}).(http.Header)
	h := trace.Clone()
	if h == nil {
		h = make(http.Header)
	}
	h.Set("Content-Type", "application/json")
	return h
}

type durableRuntimeRequest struct {
	Method string          `json:"method"`
	Path   string          `json:"path"`
	Body   json.RawMessage `json:"body,omitempty"`
}

func EncodeCreation(source *Binding, body json.RawMessage) (json.RawMessage, error) {
	path := "/v1/sessions"
	if source != nil {
		path = source.RuntimePath("/forks")
	}
	return json.Marshal(durableRuntimeRequest{Method: http.MethodPost, Path: path, Body: body})
}

func (h Host) readObject(ctx context.Context, request RuntimeRequest) (map[string]any, error) {
	request.Headers = headersFor(ctx)
	response, err := h.Runtime.Do(ctx, request)
	if err != nil {
		return nil, err
	}
	return RequireRuntimeJSON(response)
}

func (h Host) Establish(ctx context.Context, userID string, encoded json.RawMessage) (map[string]any, error) {
	var request durableRuntimeRequest
	if err := json.Unmarshal(encoded, &request); err != nil {
		return nil, err
	}
	if request.Method != http.MethodPost || request.Path == "" || len(request.Body) == 0 {
		return nil, errors.New("invalid Runtime session creation request")
	}
	return h.readObject(ctx, RuntimeRequest{Method: request.Method, Path: request.Path, Body: bytes.NewReader(request.Body), AuthenticatedUserID: userID})
}

func (h Host) Titles(ctx context.Context, userID string, ids []string) (map[string]any, error) {
	body, err := json.Marshal(map[string][]string{"ids": ids})
	if err != nil {
		return nil, err
	}
	return h.readObject(ctx, RuntimeRequest{Method: http.MethodPost, Path: "/v1/sessions/titles", Body: bytes.NewReader(body), AuthenticatedUserID: userID})
}

func (h Host) Detail(ctx context.Context, userID string, binding Binding) (map[string]any, error) {
	return h.readObject(ctx, RuntimeRequest{Method: http.MethodGet, Path: binding.RuntimePath(""), AuthenticatedUserID: userID})
}

func (h Host) Delete(ctx context.Context, userID string, binding Binding) error {
	response, err := h.Runtime.Do(ctx, RuntimeRequest{Method: http.MethodDelete, Path: binding.RuntimePath(""), Headers: headersFor(ctx), AuthenticatedUserID: userID})
	if err != nil {
		return err
	}
	if (response.StatusCode < 200 || response.StatusCode >= 300) && response.StatusCode != http.StatusNotFound {
		return &RuntimeResponseError{Response: response}
	}
	if response.Body != nil {
		_ = response.Body.Close()
	}
	return nil
}

func (h Host) Feedback(ctx context.Context, userID string, binding Binding, messageID string) (json.RawMessage, error) {
	response, err := h.Runtime.Do(ctx, RuntimeRequest{Method: http.MethodGet, Path: binding.RuntimePath("/messages/" + url.PathEscape(messageID) + "/feedback-target"), Headers: headersFor(ctx), AuthenticatedUserID: userID})
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		return nil, &RuntimeResponseError{Response: response}
	}
	defer response.Body.Close()
	var raw json.RawMessage
	err = json.NewDecoder(response.Body).Decode(&raw)
	return raw, err
}
