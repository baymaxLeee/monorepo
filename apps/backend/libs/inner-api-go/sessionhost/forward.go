package sessionhost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
)

type Host struct {
	Runtime      RuntimeClient
	Capabilities TurnCapabilityResolver
}

func (service Host) Forward(ctx context.Context, scope AuthContext, product Binding, headers http.Header, method, suffix, rawQuery string, body io.Reader, memories []UserMemory) (*http.Response, error) {
	if suffix != "" && (path.Clean(suffix) != suffix || !strings.HasPrefix(suffix, "/") || strings.ContainsAny(suffix, "\\%?#")) {
		return nil, BadRequest("invalid conversation route")
	}
	requestBody := body
	if suffix == "/stream" && method == http.MethodPost {
		var input map[string]any
		decoder := json.NewDecoder(body)
		decoder.UseNumber()
		if err := decoder.Decode(&input); err != nil {
			return nil, BadRequest("request body must be valid JSON")
		}
		if service.Capabilities == nil {
			return nil, errors.New("Runtime Turn capability resolver is not configured")
		}
		hostBindings := product.Selections
		providerID, err := service.runtimeProviderID(ctx, headers, product)
		if err != nil {
			return nil, err
		}
		capabilities, err := service.Capabilities.ResolveTurn(ctx, scope, providerID, hostBindings)
		if err != nil {
			return nil, err
		}
		if memories != nil {
			capabilities.Memories = memories
		}
		projected, err := RuntimeRunBody(product, input, capabilities)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(projected)
		if err != nil {
			return nil, err
		}
		requestBody = bytes.NewReader(encoded)
	} else if method == http.MethodPost && strings.HasPrefix(suffix, "/agents/runs/") && strings.HasSuffix(suffix, "/inputs") {
		var input map[string]any
		if err := json.NewDecoder(body).Decode(&input); err != nil {
			return nil, BadRequest("request body must be valid JSON")
		}
		projected, err := runtimeUserAttachments(product, input)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(projected)
		if err != nil {
			return nil, err
		}
		requestBody = bytes.NewReader(encoded)
	} else if suffix == "/mcp-apps/call" && method == http.MethodPost {
		var input struct {
			PluginID  string                     `json:"plugin_id"`
			CallID    string                     `json:"tool_call_id"`
			Name      string                     `json:"name"`
			Arguments map[string]json.RawMessage `json:"arguments"`
		}
		decoder := json.NewDecoder(body)
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&input); err != nil || input.CallID == "" || input.Name == "" || input.Arguments == nil {
			return nil, BadRequest("invalid MCP App tool call")
		}
		if service.Capabilities == nil {
			return nil, errors.New("plugin capability resolver is not configured")
		}
		hostBindings := product.Selections
		selected := ConversationPluginSelection{PluginID: input.PluginID}
		for _, selection := range hostBindings {
			if selection.PluginID == input.PluginID {
				selected = selection
				break
			}
		}
		plugins, err := service.Capabilities.ResolvePlugins(ctx, scope, []ConversationPluginSelection{selected})
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{"tool_call_id": input.CallID, "name": input.Name, "arguments": input.Arguments, "plugins": plugins})
		if err != nil {
			return nil, err
		}
		requestBody = bytes.NewReader(encoded)
	} else if suffix == "/model" && method == http.MethodPatch {
		if service.Capabilities == nil {
			return nil, errors.New("Runtime provider capability resolver is not configured")
		}
		var input struct {
			ProviderID      string `json:"provider_id"`
			ReasoningEffort string `json:"reasoning_effort"`
		}
		if err := json.NewDecoder(body).Decode(&input); err != nil || input.ProviderID == "" || input.ReasoningEffort == "" {
			return nil, BadRequest("provider_id and reasoning_effort are required")
		}
		provider, err := service.Capabilities.ResolveProvider(ctx, scope, &input.ProviderID)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"provider_id": provider.ID, "model": provider.Model, "reasoning_effort": input.ReasoningEffort,
		})
		if err != nil {
			return nil, err
		}
		requestBody = bytes.NewReader(encoded)
	}
	response, err := service.Runtime.Do(ctx, RuntimeRequest{
		Method: method, Path: product.RuntimePath(suffix) + querySuffix(rawQuery), Headers: headers, Body: requestBody,
		AuthenticatedUserID: scope.UserID,
	})
	if err != nil {
		return nil, err
	}
	if suffix == "/mcp-apps/call" {
		return response, nil
	}
	projected, err := ProjectRuntimeResponse(product, response)
	if err != nil {
		return nil, err
	}
	return projected, nil
}

func (service Host) runtimeProviderID(ctx context.Context, headers http.Header, product Binding) (*string, error) {
	response, err := service.Runtime.Do(ctx, RuntimeRequest{Method: http.MethodGet, Path: product.RuntimePath(""), Headers: headers})
	if err != nil {
		return nil, err
	}
	value, err := RequireRuntimeJSON(response)
	if err != nil {
		return nil, err
	}
	providerID, _ := value["provider_id"].(string)
	if providerID == "" {
		return nil, nil
	}
	return &providerID, nil
}

func RequireRuntimeJSON(response *http.Response) (map[string]any, error) {
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, &RuntimeResponseError{Response: response}
	}
	defer response.Body.Close()
	var value map[string]any
	decoder := json.NewDecoder(response.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, fmt.Errorf("decode Runtime response: %w", err)
	}
	return value, nil
}

func ProjectRuntimeResponse(product Binding, response *http.Response) (*http.Response, error) {
	if response.Body == nil || response.StatusCode == http.StatusNoContent || response.StatusCode == http.StatusNotModified ||
		!strings.Contains(response.Header.Get("Content-Type"), "application/json") {
		return response, nil
	}
	defer response.Body.Close()
	var value any
	decoder := json.NewDecoder(response.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, fmt.Errorf("decode Runtime response: %w", err)
	}
	body, err := json.Marshal(ProjectRuntimeValue(product, value))
	if err != nil {
		return nil, err
	}
	response.Body = io.NopCloser(bytes.NewReader(body))
	response.ContentLength = -1
	response.Header.Del("Content-Length")
	return response, nil
}

func (product Binding) RuntimePath(suffix string) string {
	return "/v1/sessions/" + url.PathEscape(product.RuntimeSessionID) + suffix
}

func querySuffix(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	return "?" + rawQuery
}
