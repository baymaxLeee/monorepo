package sessionhost

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
)

var sessionPath = regexp.MustCompile(`^/(?:v1/)?sessions`)

func ProjectContract(runtimeDocument []byte) (map[string]any, error) {
	var runtimeContract any
	if err := json.Unmarshal(runtimeDocument, &runtimeContract); err != nil {
		return nil, err
	}
	contract, ok := ProjectRuntimeContract(runtimeContract).(map[string]any)
	if !ok {
		return nil, errors.New("Runtime OpenAPI document must be an object")
	}
	paths := object(contract["paths"])
	projectedPaths := make(map[string]any, len(paths)+1)
	for path, operation := range paths {
		projectedPaths[sessionPath.ReplaceAllString(path, "/conversations")] = operation
	}
	delete(projectedPaths, "/conversations/titles")
	contract["paths"] = projectedPaths
	startStream := object(object(projectedPaths["/conversations/{conversation_id}/stream"])["post"])
	startOK := object(object(startStream["responses"])["200"])
	delete(object(startOK["headers"]), "x-agent-run-started-at")

	components := object(contract["components"])
	schemas := object(components["schemas"])
	appCall := object(schemas["MCPAppCallInput"])
	delete(object(appCall["properties"]), "plugins")
	object(appCall["properties"])["plugin_id"] = map[string]any{"type": "string", "minLength": 1}
	appCall["required"] = []any{"tool_call_id", "plugin_id", "name", "arguments"}
	// These are internal product -> Runtime orchestration fields. The browser-facing
	// contract cannot override conversation-owned plugin selection or host policy.
	run := object(schemas["AgentRunRequest"])
	delete(object(run["properties"]), "capabilities")
	run["required"] = slices.DeleteFunc(array(run["required"]), func(value any) bool { return value == "capabilities" })
	delete(schemas, "TurnCapabilities")
	delete(schemas, "CreateConversationInput")

	schemas["UpdateConversationModelInput"] = map[string]any{
		"type": "object", "required": []any{"provider_id", "reasoning_effort"}, "additionalProperties": false,
		"properties": map[string]any{
			"provider_id":      map[string]any{"type": "string", "minLength": float64(1), "maxLength": float64(32)},
			"reasoning_effort": map[string]any{"$ref": "#/components/schemas/ReasoningEffort"},
		},
	}
	conversationDetail := object(schemas["ConversationDetail"])
	conversationDetail["required"] = append(array(conversationDetail["required"]), "title")
	detailProperties := object(conversationDetail["properties"])
	detailProperties["title"] = map[string]any{"type": "string"}
	detailProperties["has_custom_title"] = map[string]any{"type": "boolean"}
	conversationDetail["properties"] = detailProperties
	schemas["ConversationDetail"] = conversationDetail

	contextCategory := object(schemas["ConversationContextCategory"])
	contextProperties := object(contextCategory["properties"])
	contextID := object(contextProperties["id"])
	values := array(contextID["enum"])
	for index, value := range values {
		if value == "session" {
			values[index] = "conversation"
		}
	}
	contextID["enum"] = values
	contextProperties["id"] = contextID
	contextCategory["properties"] = contextProperties
	schemas["ConversationContextCategory"] = contextCategory
	delete(projectedPaths, "/conversations/{conversation_id}/messages/{message_id}/feedback-target")
	return contract, nil
}

func productName(value string) string {
	const sourceSessionCamel = "__RUNTIME_OWNER_CAMEL__"
	const sourceSessionSnake = "__RUNTIME_OWNER_SNAKE__"
	const parentSessionCamel = "__RUNTIME_PARENT_CAMEL__"
	const parentSessionSnake = "__RUNTIME_PARENT_SNAKE__"
	value = strings.ReplaceAll(value, "sourceSessionId", sourceSessionCamel)
	value = strings.ReplaceAll(value, "source_session_id", sourceSessionSnake)
	value = strings.ReplaceAll(value, "parentSessionId", parentSessionCamel)
	value = strings.ReplaceAll(value, "parent_session_id", parentSessionSnake)
	value = strings.ReplaceAll(value, "Sessions", "Conversations")
	value = strings.ReplaceAll(value, "Session", "Conversation")
	value = strings.ReplaceAll(value, "sessionId", "conversationId")
	value = strings.ReplaceAll(value, "session_id", "conversation_id")
	value = strings.ReplaceAll(value, sourceSessionCamel, "sourceSessionId")
	value = strings.ReplaceAll(value, sourceSessionSnake, "source_session_id")
	value = strings.ReplaceAll(value, parentSessionCamel, "parentSessionId")
	return strings.ReplaceAll(value, parentSessionSnake, "parent_session_id")
}

func ProjectRuntimeContract(value any) any {
	switch typed := value.(type) {
	case []any:
		result := make([]any, 0, len(typed))
		for _, child := range typed {
			parameter := object(child)
			if parameter["in"] == "header" && parameter["name"] == "X-Authenticated-User-ID" {
				continue
			}
			result = append(result, ProjectRuntimeContract(child))
		}
		return result
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, child := range typed {
			result[productName(key)] = ProjectRuntimeContract(child)
		}
		return result
	case string:
		return productName(typed)
	default:
		return value
	}
}

func object(value any) map[string]any {
	result, _ := value.(map[string]any)
	if result == nil {
		return map[string]any{}
	}
	return result
}

func array(value any) []any {
	result, _ := value.([]any)
	return result
}
