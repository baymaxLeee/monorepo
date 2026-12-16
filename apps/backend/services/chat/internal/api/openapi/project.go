package openapi

import (
	"encoding/json"
	"os"
	"reflect"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func Project(runtimeDocument []byte) ([]byte, error) {
	contract, err := sessionhost.ProjectContract(runtimeDocument)
	if err != nil {
		return nil, err
	}
	projectedPaths := object(contract["paths"])
	info := object(contract["info"])
	info["title"] = "Chat Product API"
	info["description"] = "Thin Web conversation product facade over Runtime"
	contract["info"] = info

	health := object(object(projectedPaths["/healthz"])["get"])
	health["operationId"] = "chatHealthz"
	object(projectedPaths["/healthz"])["get"] = health

	components := object(contract["components"])
	schemas := object(components["schemas"])
	stringSchema := map[string]any{"type": "string"}
	schemas["ConversationSettings"] = schemas["Conversation"]
	for _, suffix := range []string{"/model", "/authorization-mode"} {
		operation := object(object(projectedPaths["/conversations/{conversation_id}"+suffix])["patch"])
		ok := object(object(operation["responses"])["200"])
		object(object(ok["content"])["application/json"])["schema"] = map[string]any{"$ref": "#/components/schemas/ConversationSettings"}
	}
	schemas["Conversation"] = map[string]any{
		"type":     "object",
		"required": []any{"id", "user_id", "tenant_id", "workspace_id", "title", "created_at", "updated_at"},
		"properties": map[string]any{
			"id": stringSchema, "user_id": stringSchema, "tenant_id": stringSchema, "workspace_id": stringSchema,
			"title":      stringSchema,
			"created_at": map[string]any{"type": "string", "format": "date-time"},
			"updated_at": map[string]any{"type": "string", "format": "date-time"},
		},
	}
	// Fork is a Chat-owned response. Interaction source_session_id fields,
	// in contrast, must keep their Runtime identities.
	fork := object(object(projectedPaths["/conversations/{conversation_id}/forks"])["post"])
	created := object(object(fork["responses"])["201"])
	object(object(created["content"])["application/json"])["schema"] = map[string]any{
		"type": "object", "required": []any{"id", "source_conversation_id", "source_message_id"},
		"properties": map[string]any{
			"id": stringSchema, "source_conversation_id": stringSchema, "source_message_id": stringSchema,
		},
	}
	schemas["CreateConversationInput"] = map[string]any{
		"type": "object", "required": []any{"request_id"}, "additionalProperties": false,
		"properties": map[string]any{
			"request_id":         map[string]any{"type": "string", "minLength": float64(8), "maxLength": float64(64)},
			"title":              map[string]any{"type": "string", "minLength": float64(1), "maxLength": float64(200)},
			"provider_id":        map[string]any{"type": "string", "maxLength": float64(32), "nullable": true},
			"reasoning_effort":   map[string]any{"$ref": "#/components/schemas/ReasoningEffort", "nullable": true},
			"authorization_mode": map[string]any{"$ref": "#/components/schemas/AuthorizationMode", "nullable": true},
		},
	}
	schemas["UpdateConversationInput"] = map[string]any{
		"type": "object", "required": []any{"title"}, "additionalProperties": false,
		"properties": map[string]any{"title": map[string]any{"type": "string", "minLength": float64(1), "maxLength": float64(200)}},
	}
	addMemorySchemas(schemas)
	components["schemas"] = schemas
	contract["components"] = components

	conversationPath := object(projectedPaths["/conversations/{conversation_id}"])
	conversationPath["patch"] = map[string]any{
		"operationId": "updateConversation",
		"parameters":  []any{map[string]any{"name": "conversation_id", "in": "path", "required": true, "schema": stringSchema}},
		"requestBody": map[string]any{"required": true, "content": map[string]any{
			"application/json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/UpdateConversationInput"}},
		}},
		"responses": map[string]any{"200": map[string]any{
			"description": "updated conversation metadata", "content": map[string]any{
				"application/json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/Conversation"}},
			},
		}},
	}
	projectedPaths["/conversations/{conversation_id}"] = conversationPath
	conversationsPath := object(projectedPaths["/conversations"])
	schemas["ConversationSummary"] = map[string]any{
		"type": "object", "required": []string{"id", "title", "updated_at"},
		"properties": map[string]any{
			"id": stringSchema, "title": stringSchema,
			"updated_at": map[string]any{"type": "string", "format": "date-time"},
		},
	}
	schemas["ConversationPage"] = map[string]any{
		"type": "object", "required": []string{"items", "next_cursor"},
		"properties": map[string]any{
			"items":       map[string]any{"type": "array", "items": map[string]any{"$ref": "#/components/schemas/ConversationSummary"}},
			"next_cursor": map[string]any{"type": "string", "nullable": true},
		},
	}
	conversationsPath["get"] = map[string]any{
		"operationId": "listConversations",
		"parameters": []any{map[string]any{
			"in": "query", "name": "cursor", "schema": map[string]any{"type": "string", "maxLength": 256},
		}},
		"responses": map[string]any{
			"200": map[string]any{
				"description": "Up to 40 recent conversations in the authenticated scope",
				"content":     map[string]any{"application/json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/ConversationPage"}}},
			},
			"400": map[string]any{"description": "Invalid cursor"},
		},
	}
	projectedPaths["/conversations"] = conversationsPath
	rating := map[string]any{"type": "string", "enum": []string{"up", "down"}}
	schemas["MessageRating"] = rating
	refRating := map[string]any{"$ref": "#/components/schemas/MessageRating"}
	schemas["MessageFeedbackList"] = objectPropertySchema("ratings", map[string]any{"type": "object", "additionalProperties": refRating})
	feedbackInput := map[string]any{"type": "object", "required": []string{"message_id", "rating"}, "additionalProperties": false,
		"properties": map[string]any{"message_id": map[string]any{"type": "string", "minLength": 1, "maxLength": 128}, "rating": map[string]any{"type": "string", "enum": []string{"up", "down", "clear"}}}}
	params := []any{map[string]any{"name": "session_id", "in": "path", "required": true, "schema": stringSchema}}
	projectedPaths["/feedback/{session_id}"] = map[string]any{
		"get": map[string]any{"operationId": "listMessageFeedback", "parameters": params, "responses": map[string]any{"200": map[string]any{"description": "Current user's ratings", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/MessageFeedbackList"}}}}}},
		"put": map[string]any{"operationId": "setMessageFeedback", "parameters": params, "requestBody": map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": feedbackInput}}}, "responses": map[string]any{"204": map[string]any{"description": "Rating saved"}, "404": map[string]any{"description": "Unknown reply"}, "409": map[string]any{"description": "Unsettled reply"}}},
	}
	addMemoryPaths(projectedPaths)
	return json.MarshalIndent(contract, "", "  ")
}

func addMemorySchemas(schemas map[string]any) {
	ref := func(name string) map[string]any { return map[string]any{"$ref": "#/components/schemas/" + name} }
	schemas["MemoryCategory"] = map[string]any{
		"type": "string", "enum": []any{"preference", "profile", "project", "instruction"},
	}
	schemas["UserMemory"] = map[string]any{
		"type": "object", "required": []any{"id", "category", "content", "confidence"},
		"properties": map[string]any{
			"id": map[string]any{"type": "string"}, "category": ref("MemoryCategory"),
			"content": map[string]any{"type": "string"}, "confidence": map[string]any{"type": "integer"},
		},
	}
	schemas["MemoryCandidate"] = map[string]any{
		"type": "object", "required": []any{"id", "category", "content", "reason", "supersedesId", "createdAt"},
		"properties": map[string]any{
			"id": map[string]any{"type": "string"}, "category": ref("MemoryCategory"),
			"content": map[string]any{"type": "string"}, "reason": map[string]any{"type": "string", "nullable": true},
			"supersedesId": map[string]any{"type": "string", "nullable": true},
			"createdAt":    map[string]any{"type": "string", "format": "date-time"},
		},
	}
	schemas["UserMemoryList"] = objectListSchema("memories", ref("UserMemory"))
	schemas["MemoryCandidateList"] = objectListSchema("candidates", ref("MemoryCandidate"))
	schemas["UpdateMemoryCandidate"] = map[string]any{
		"type": "object", "minProperties": float64(1),
		"properties": map[string]any{
			"category": ref("MemoryCategory"),
			"content":  map[string]any{"type": "string", "minLength": float64(5), "maxLength": float64(500)},
		},
	}
	schemas["UpdatedMemoryCandidate"] = objectPropertySchema("candidate", ref("MemoryCandidate"))
	schemas["ApprovedMemory"] = objectPropertySchema("memory", ref("UserMemory"))
	schemas["RejectedMemory"] = objectPropertySchema("rejected", map[string]any{"type": "boolean"})
	schemas["DeletedMemory"] = objectPropertySchema("deleted", map[string]any{"type": "boolean"})
}

func addMemoryPaths(paths map[string]any) {
	response := func(description, schema string) map[string]any {
		return map[string]any{"200": map[string]any{
			"description": description,
			"content": map[string]any{"application/json": map[string]any{
				"schema": map[string]any{"$ref": "#/components/schemas/" + schema},
			}},
		}}
	}
	idParameter := []any{map[string]any{
		"name": "id", "in": "path", "required": true, "schema": map[string]any{"type": "string"},
	}}
	paths["/memories"] = map[string]any{"get": map[string]any{
		"operationId": "listActiveMemories", "responses": response("list active user memories", "UserMemoryList"),
	}}
	paths["/memories/candidates"] = map[string]any{"get": map[string]any{
		"operationId": "listMemoryCandidates", "responses": response("list pending memory candidates", "MemoryCandidateList"),
	}}
	paths["/memories/candidates/{id}"] = map[string]any{"patch": map[string]any{
		"operationId": "updateMemoryCandidate", "parameters": idParameter,
		"requestBody": map[string]any{"required": true, "content": map[string]any{
			"application/json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/UpdateMemoryCandidate"}},
		}},
		"responses": response("edit a pending memory candidate before approval", "UpdatedMemoryCandidate"),
	}}
	paths["/memories/candidates/{id}/approve"] = map[string]any{"post": map[string]any{
		"operationId": "approveMemoryCandidate", "parameters": idParameter,
		"responses": response("approve a memory candidate into active memory", "ApprovedMemory"),
	}}
	paths["/memories/candidates/{id}/reject"] = map[string]any{"post": map[string]any{
		"operationId": "rejectMemoryCandidate", "parameters": idParameter,
		"responses": response("reject a memory candidate", "RejectedMemory"),
	}}
	paths["/memories/{id}"] = map[string]any{"delete": map[string]any{
		"operationId": "deleteMemory", "parameters": idParameter,
		"responses": response("delete a stored memory", "DeletedMemory"),
	}}
}

func objectListSchema(name string, item map[string]any) map[string]any {
	return map[string]any{
		"type": "object", "required": []any{name},
		"properties": map[string]any{name: map[string]any{"type": "array", "items": item}},
	}
}

func objectPropertySchema(name string, property map[string]any) map[string]any {
	return map[string]any{
		"type": "object", "required": []any{name}, "properties": map[string]any{name: property},
	}
}

func ProjectFile(path string) ([]byte, error) {
	document, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Project(document)
}

func Equivalent(left, right []byte) bool {
	var leftValue, rightValue any
	if json.Unmarshal(left, &leftValue) != nil || json.Unmarshal(right, &rightValue) != nil {
		return false
	}
	return reflect.DeepEqual(leftValue, rightValue)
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
