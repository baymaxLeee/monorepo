package application

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

type ModelConfig struct {
	ProviderID         string `json:"providerId"`
	Binding            string `json:"binding"`
	Model              string `json:"model"`
	ContextWindow      int    `json:"contextWindow"`
	MaxOutputTokens    int    `json:"maxOutputTokens"`
	SupportsImageInput bool   `json:"supportsImageInput"`
}

func modelBinding(p domain.Provider) string {
	// Bind configuration and revision, never credentials, to one authorization scope.
	b, _ := json.Marshal([]any{p.ID, p.TenantID, p.WorkspaceID, p.Model, p.Kind, p.ResponsesDialect, p.ContextWindow, p.MaxOutputTokens, p.SupportsImageInput, p.UpdatedAt.UnixNano()})
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func PublicModel(p domain.Provider) (ModelConfig, error) {
	if !p.IsEnabled || p.Kind != "chat" || p.ContextWindow == nil || *p.ContextWindow < 1 || p.MaxOutputTokens == nil || *p.MaxOutputTokens < 1 || p.Model == "" {
		return ModelConfig{}, Conflict("model unavailable")
	}
	return ModelConfig{p.ID, modelBinding(p), p.Model, *p.ContextWindow, *p.MaxOutputTokens, p.SupportsImageInput}, nil
}

type object = map[string]any

func keys(m object, allowed string) bool {
	if m == nil {
		return false
	}
	for k := range m {
		if k == "" || strings.Contains(k, " ") || !strings.Contains(" "+allowed+" ", " "+k+" ") {
			return false
		}
	}
	return true
}
func oneOf(v any, options ...string) bool {
	for _, item := range options {
		if v == item {
			return true
		}
	}
	return false
}
func shape(v any, allowed string) bool { m, _ := v.(object); return keys(m, allowed) }
func nonempty(v any) bool {
	text, _ := v.(string)
	return text != ""
}
func typedOptions(req object) bool {
	for key, value := range req {
		switch key {
		case "instructions":
			if _, ok := value.(string); !ok {
				return false
			}
		case "parallel_tool_calls":
			if _, ok := value.(bool); !ok {
				return false
			}
		case "temperature", "top_p":
			if _, ok := value.(float64); !ok {
				return false
			}
		}
	}
	return true
}
func contentOK(v any, images bool) bool {
	if _, ok := v.(string); ok {
		return true
	}
	parts, ok := v.([]any)
	if !ok {
		return false
	}
	for _, raw := range parts {
		part, _ := raw.(object)
		switch part["type"] {
		case "input_text", "output_text":
			if _, valid := part["text"].(string); !valid || !keys(part, "type text") {
				return false
			}
		case "input_image":
			data, _ := part["image_url"].(string)
			if !images || !keys(part, "type image_url detail") || !strings.HasPrefix(data, "data:image/") || !strings.Contains(data, ";base64,") {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func validateStateless(body []byte, p domain.Provider) ([]byte, error) {
	cfg, err := PublicModel(p)
	if err != nil {
		return nil, err
	}
	invalid := BadRequest("unsupported stateless Responses request")
	var req object
	if json.Unmarshal(body, &req) != nil || !keys(req, "model stream store input instructions tools tool_choice parallel_tool_calls max_output_tokens reasoning text include temperature top_p") || !typedOptions(req) || req["model"] != cfg.Model || req["store"] != false || req["stream"] != true {
		return nil, invalid
	}
	limit, ok := req["max_output_tokens"].(float64)
	if !ok || limit < 1 || limit > float64(cfg.MaxOutputTokens) || limit != float64(int(limit)) {
		return nil, invalid
	}
	if raw, ok := req["include"]; ok {
		fields, ok := raw.([]any)
		if !ok || len(fields) != 1 || fields[0] != "reasoning.encrypted_content" {
			return nil, invalid
		}
		delete(req, "include")
	}
	if raw, ok := req["reasoning"]; ok {
		reasoning, _ := raw.(object)
		if !keys(reasoning, "effort summary") || !oneOf(reasoning["effort"], "none", "minimal", "low", "medium", "high", "xhigh", "max") || reasoning["summary"] != nil && !oneOf(reasoning["summary"], "auto", "concise", "detailed") {
			return nil, invalid
		}
	}
	if raw, ok := req["text"]; ok {
		text, _ := raw.(object)
		format, _ := text["format"].(object)
		if !keys(text, "format") || !keys(format, "type name description schema strict") || !oneOf(format["type"], "json_schema", "json_object", "text") {
			return nil, invalid
		}
	}
	if raw, ok := req["tool_choice"]; ok && !oneOf(raw, "auto", "none", "required") {
		choice, _ := raw.(object)
		if !keys(choice, "type name") || !oneOf(choice["type"], "function", "custom") {
			return nil, invalid
		}
	}
	if raw, ok := req["tools"]; ok {
		tools, ok := raw.([]any)
		if !ok {
			return nil, invalid
		}
		for _, item := range tools {
			t, _ := item.(object)
			switch t["type"] {
			case "function":
				if !nonempty(t["name"]) || !keys(t, "type name description parameters strict") {
					return nil, invalid
				}
			case "custom":
				if t["name"] != "apply_patch" || !keys(t, "type name description format") || !shape(t["format"], "type definition syntax") {
					return nil, invalid
				}
			default:
				return nil, invalid
			}
		}
	}
	input, ok := req["input"].([]any)
	if !ok || len(input) == 0 {
		return nil, invalid
	}
	for _, item := range input {
		m, _ := item.(object)
		switch m["type"] {
		case nil, "message":
			if !keys(m, "type role content phase") || !oneOf(m["role"], "user", "assistant", "developer", "system") || !contentOK(m["content"], cfg.SupportsImageInput) {
				return nil, invalid
			}
		case "function_call":
			if !nonempty(m["call_id"]) || !nonempty(m["name"]) || !keys(m, "type call_id name arguments") {
				return nil, invalid
			}
		case "custom_tool_call":
			if m["name"] != "apply_patch" || !nonempty(m["call_id"]) || !keys(m, "type call_id name input") {
				return nil, invalid
			}
		case "custom_tool_call_output", "function_call_output":
			if !nonempty(m["call_id"]) || !keys(m, "type call_id output") || !contentOK(m["output"], cfg.SupportsImageInput) {
				return nil, invalid
			}
		default:
			return nil, invalid
		}
	}
	return json.Marshal(req)
}
