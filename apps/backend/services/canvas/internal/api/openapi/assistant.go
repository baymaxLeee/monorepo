package openapi

import (
	"fmt"
	"strings"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

// Only the shared session operations are public. Canvas owns the binding and
// never exposes a general session creator, fork, or whole-session deletion.
func AddAssistant(spec map[string]any, runtime []byte) error {
	projection, err := sessionhost.ProjectContract(runtime)
	if err != nil {
		return err
	}
	paths := spec["paths"].(map[string]any)
	schemas := spec["components"].(map[string]any)["schemas"].(map[string]any)
	for name, schema := range projection["components"].(map[string]any)["schemas"].(map[string]any) {
		if _, ok := schemas[name]; ok {
			panic("duplicate schema " + name)
		}
		schemas[name] = schema
	}
	for _, route := range assistantRoutes {
		method, path, _ := strings.Cut(route, " ")
		path = strings.Replace(path, "{id}", "{conversation_id}", 1)
		method = strings.ToLower(method)
		operation := projection["paths"].(map[string]any)[path].(map[string]any)[method]
		if operation == nil {
			return fmt.Errorf("missing session operation %s", route)
		}
		if paths[path] == nil {
			paths[path] = map[string]any{}
		}
		paths[path].(map[string]any)[method] = operation
	}
	binding := "/projects/{projectId}/canvases/{canvasId}/assistant"
	params := pathParameters(binding)
	result := map[string]any{"type": "object", "properties": map[string]any{"id": map[string]any{"type": "string"}}}
	response := map[string]any{"200": map[string]any{"description": "Assistant binding. ID omitted before first send.", "content": map[string]any{"application/json": map[string]any{"schema": result}}}}
	input := map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{
		"provider_id":        map[string]any{"type": "string", "nullable": true},
		"reasoning_effort":   map[string]any{"$ref": "#/components/schemas/ReasoningEffort"},
		"authorization_mode": map[string]any{"$ref": "#/components/schemas/AuthorizationMode"},
	}}
	paths[binding] = map[string]any{
		"get":  map[string]any{"operationId": "canvasGetAssistant", "parameters": params, "responses": response},
		"post": map[string]any{"operationId": "canvasStartAssistant", "parameters": params, "requestBody": map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": input}}}, "responses": response},
	}
	return nil
}
