package sessionhost

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

func ProjectRuntimeValue(product Binding, value any) any {
	switch typed := value.(type) {
	case []any:
		projected := make([]any, len(typed))
		for index, item := range typed {
			projected[index] = ProjectRuntimeValue(product, item)
		}
		return projected
	case map[string]any:
		projected := make(map[string]any, len(typed))
		_, hasNumericTokens := numericValue(typed["tokens"])
		for key, child := range typed {
			projectedKey := strings.ReplaceAll(strings.ReplaceAll(key, "sessionId", "conversationId"), "session_id", "conversation_id")
			switch {
			case key == "mcpAppResource" || key == "interaction_bindings" || key == "sourceSessionId" || key == "source_session_id" || key == "parentSessionId" || key == "parent_session_id":
				projected[key] = child
				continue
			case key == "id" && child == "session" && hasNumericTokens:
				projected[projectedKey] = "conversation"
			case child == product.RuntimeSessionID:
				projected[projectedKey] = product.ID
			default:
				projected[projectedKey] = ProjectRuntimeValue(product, child)
			}
		}
		return projected
	case string:
		runtimePath := "/sessions/" + url.PathEscape(product.RuntimeSessionID)
		productPath := "/conversations/" + url.PathEscape(product.ID)
		return strings.ReplaceAll(typed, "/api/"+product.Product+"-server"+runtimePath, "/api/"+product.Product+"-server"+productPath)
	default:
		return value
	}
}

func RuntimeRunBody(product Binding, body map[string]any, capabilities TurnCapabilities) (map[string]any, error) {
	if value, exists := body["id"]; exists && value != product.ID {
		return nil, BadRequest("chat request id does not match the route conversation")
	}
	message, _ := body["message"].(map[string]any)
	if body["trigger"] == "submit-message" && message["role"] == "assistant" {
		return nil, BadRequest("assistant messages cannot be submitted as tool continuations")
	}
	result := make(map[string]any, len(body)+1)
	for key, value := range body {
		result[key] = value
	}
	if message, ok := result["message"].(map[string]any); ok && message["role"] == "user" {
		projected, err := runtimeUserAttachments(product, message)
		if err != nil {
			return nil, err
		}
		result["message"] = projected
	}
	delete(result, "client_capabilities")
	delete(result, "host_context")
	delete(result, "capabilities")
	delete(result, "plugin_activations")
	result["id"] = product.RuntimeSessionID
	result["capabilities"] = capabilities
	return result, nil
}

// Only the attachment URL crosses namespaces. Text and tool data are opaque.
func runtimeUserAttachments(product Binding, message map[string]any) (map[string]any, error) {
	parts, ok := message["parts"].([]any)
	if !ok {
		return message, nil
	}
	projected := slices.Clone(parts)
	for i, value := range parts {
		part, ok := value.(map[string]any)
		if !ok || part["type"] != "file" {
			continue
		}
		raw, _ := part["url"].(string)
		canonical, err := runtimeFileURL(product, raw)
		if err != nil {
			return nil, err
		}
		projectedPart := maps.Clone(part)
		projectedPart["url"] = canonical
		projected[i] = projectedPart
	}
	result := maps.Clone(message)
	result["parts"] = projected
	return result, nil
}

func runtimeFileURL(product Binding, raw string) (string, error) {
	prefix := "/api/" + product.Product + "-server/conversations/" + url.PathEscape(product.ID) + "/files/"
	tail, inConversation := strings.CutPrefix(raw, prefix)
	id, content := strings.CutSuffix(tail, "/content")
	if !inConversation || !content || !validFileID.MatchString(id) {
		return "", BadRequest("file attachments must reference a file in this conversation")
	}
	return "/api/" + product.Product + "-server/sessions/" + url.PathEscape(product.RuntimeSessionID) + "/files/" + id + "/content", nil
}

var validFileID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

func numericValue(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case float32:
		return float64(typed), true
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	case json.Number:
		parsed, err := typed.Float64()
		return parsed, err == nil
	case fmt.Stringer:
		return 0, false
	default:
		return 0, false
	}
}
