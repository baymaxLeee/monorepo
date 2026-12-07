package openapi

func ref(name string) map[string]any { return map[string]any{"$ref": "#/components/schemas/" + name} }
func nullable(schema map[string]any) map[string]any {
	return map[string]any{"anyOf": []any{schema, map[string]any{"type": "null"}}}
}
func jsonResponse(description string, schema map[string]any) map[string]any {
	return map[string]any{"description": description, "content": map[string]any{"application/json": map[string]any{"schema": schema}}}
}
func requestBody(schema map[string]any) map[string]any {
	return map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": schema}}}
}

func Document() map[string]any {
	kinds := []string{"chat", "image", "video", "embedding", "rerank"}
	pricing := map[string]any{"type": "object", "required": []string{"currency", "unit", "unit_price_micros"}, "properties": map[string]any{
		"currency":          map[string]any{"type": "string", "pattern": "^[A-Z]{3}$"},
		"unit":              map[string]any{"type": "string", "enum": []string{"generated_item", "generated_second"}},
		"unit_price_micros": map[string]any{"type": "integer", "minimum": 0, "maximum": 2147483647},
	}}
	provider := map[string]any{"type": "object", "required": []string{"id", "user_id", "workspace_id", "tenant_id", "model", "provider_kind", "responses_dialect", "base_url", "api_key_masked", "pricing", "context_window_k", "max_output_tokens_k", "supports_image_input", "is_default", "is_enabled", "created_at", "updated_at"}, "properties": map[string]any{
		"id": map[string]any{"type": "string"}, "user_id": map[string]any{"type": "string"}, "workspace_id": map[string]any{"type": "string"}, "tenant_id": map[string]any{"type": "string"},
		"model": map[string]any{"type": "string"}, "provider_kind": map[string]any{"type": "string", "enum": kinds},
		"responses_dialect": nullable(map[string]any{"type": "string", "enum": []string{"ark_responses"}}),
		"base_url":          map[string]any{"type": "string", "format": "uri"}, "api_key_masked": map[string]any{"type": "string"},
		"pricing": nullable(ref("ProviderPricing")), "context_window_k": nullable(map[string]any{"type": "number"}), "max_output_tokens_k": nullable(map[string]any{"type": "number"}),
		"supports_image_input": map[string]any{"type": "boolean"}, "is_default": map[string]any{"type": "boolean"}, "is_enabled": map[string]any{"type": "boolean"},
		"created_at": map[string]any{"type": "string", "format": "date-time"}, "updated_at": map[string]any{"type": "string", "format": "date-time"},
	}}
	create := map[string]any{"type": "object", "required": []string{"model", "responses_dialect", "base_url", "api_key"}, "properties": map[string]any{
		"model": map[string]any{"type": "string", "minLength": 1, "maxLength": 128}, "provider_kind": map[string]any{"type": "string", "enum": kinds, "default": "chat"},
		"responses_dialect": nullable(map[string]any{"type": "string", "enum": []string{"ark_responses"}}), "base_url": map[string]any{"type": "string", "format": "uri", "maxLength": 2083},
		"api_key": map[string]any{"type": "string", "minLength": 1, "maxLength": 4096}, "pricing": nullable(ref("ProviderPricing")),
		"context_window_k": nullable(map[string]any{"type": "number", "minimum": 1, "maximum": 2048, "multipleOf": 0.25}), "max_output_tokens_k": nullable(map[string]any{"type": "number", "minimum": 0.25, "maximum": 1024, "multipleOf": 0.25}),
		"supports_image_input": map[string]any{"type": "boolean", "default": false}, "is_default": map[string]any{"type": "boolean", "default": false}, "is_enabled": map[string]any{"type": "boolean", "default": true},
	}}
	updateProperties := map[string]any{}
	for name, schema := range create["properties"].(map[string]any) {
		updateProperties[name] = nullable(schema.(map[string]any))
	}
	update := map[string]any{"type": "object", "properties": updateProperties}
	testInput := map[string]any{"type": "object", "properties": map[string]any{"model": nullable(map[string]any{"type": "string"}), "base_url": nullable(map[string]any{"type": "string", "format": "uri"}), "api_key": nullable(map[string]any{"type": "string"})}}
	testResult := map[string]any{"type": "object", "required": []string{"ok"}, "properties": map[string]any{"ok": map[string]any{"type": "boolean"}, "latency_ms": nullable(map[string]any{"type": "integer"}), "sample": nullable(map[string]any{"type": "string"}), "error": nullable(map[string]any{"type": "string"})}}
	balance := map[string]any{"type": "object", "required": []string{"limitTokens", "usedTokens", "reservedTokens", "remainingTokens", "periodStart", "periodEnd"}, "properties": map[string]any{
		"limitTokens": map[string]any{"type": "integer", "format": "int64"}, "usedTokens": map[string]any{"type": "integer", "format": "int64"}, "reservedTokens": map[string]any{"type": "integer", "format": "int64"}, "remainingTokens": map[string]any{"type": "integer", "format": "int64"}, "periodStart": map[string]any{"type": "string", "format": "date-time"}, "periodEnd": map[string]any{"type": "string", "format": "date-time"},
	}}
	providerParameter := map[string]any{"name": "provider_id", "in": "path", "required": true, "schema": map[string]any{"type": "string"}}
	userParameter := map[string]any{"name": "user_id", "in": "path", "required": true, "schema": map[string]any{"type": "string"}}
	return map[string]any{
		"openapi": "3.1.0", "info": map[string]any{"title": "AI Gateway API", "version": "1.0.0"},
		"paths": map[string]any{
			"/providers": map[string]any{
				"get":  map[string]any{"operationId": "list_providers", "responses": map[string]any{"200": jsonResponse("Configured providers", map[string]any{"type": "array", "items": ref("ModelProvider")})}},
				"post": map[string]any{"operationId": "create_provider", "requestBody": requestBody(ref("CreateModelProviderInput")), "responses": map[string]any{"201": jsonResponse("Created provider", ref("ModelProvider"))}},
			},
			"/providers/{provider_id}": map[string]any{
				"get":    map[string]any{"operationId": "get_provider", "parameters": []any{providerParameter}, "responses": map[string]any{"200": jsonResponse("Provider", ref("ModelProvider"))}},
				"patch":  map[string]any{"operationId": "update_provider", "parameters": []any{providerParameter}, "requestBody": requestBody(ref("UpdateModelProviderInput")), "responses": map[string]any{"200": jsonResponse("Updated provider", ref("ModelProvider"))}},
				"delete": map[string]any{"operationId": "delete_provider", "parameters": []any{providerParameter}, "responses": map[string]any{"204": map[string]any{"description": "Provider deleted"}}},
			},
			"/providers/bulk-delete":               map[string]any{"post": map[string]any{"operationId": "bulk_delete_providers", "requestBody": requestBody(ref("BulkDeleteModelProvidersInput")), "responses": map[string]any{"200": jsonResponse("Deleted providers", ref("BulkDeleteModelProvidersResult"))}}},
			"/providers/{provider_id}/set-default": map[string]any{"post": map[string]any{"operationId": "set_default_provider", "parameters": []any{providerParameter}, "responses": map[string]any{"200": jsonResponse("Default provider", ref("ModelProvider"))}}},
			"/providers/{provider_id}/test":        map[string]any{"post": map[string]any{"operationId": "test_provider", "parameters": []any{providerParameter}, "requestBody": requestBody(ref("TestModelProviderInput")), "responses": map[string]any{"200": jsonResponse("Provider probe", ref("TestModelProviderResult"))}}},
			"/quotas/users/{user_id}": map[string]any{
				"get": map[string]any{"operationId": "get_user_token_quota", "parameters": []any{userParameter}, "responses": map[string]any{"200": jsonResponse("Current platform token quota", ref("UserTokenQuota"))}},
				"put": map[string]any{"operationId": "set_user_token_quota", "parameters": []any{userParameter}, "requestBody": requestBody(map[string]any{"type": "object", "required": []string{"limitTokens"}, "properties": map[string]any{"limitTokens": map[string]any{"type": "integer", "format": "int64", "minimum": 0}}}), "responses": map[string]any{"200": jsonResponse("Updated platform token quota", ref("UserTokenQuota"))}},
			},
		},
		"components": map[string]any{"schemas": map[string]any{
			"ProviderPricing": pricing, "ModelProvider": provider, "CreateModelProviderInput": create, "UpdateModelProviderInput": update,
			"TestModelProviderInput": testInput, "TestModelProviderResult": testResult, "UserTokenQuota": balance,
			"BulkDeleteModelProvidersInput":  map[string]any{"type": "object", "required": []string{"ids"}, "properties": map[string]any{"ids": map[string]any{"type": "array", "minItems": 1, "maxItems": 100, "items": map[string]any{"type": "string"}}}},
			"BulkDeleteModelProvidersResult": map[string]any{"type": "object", "required": []string{"deleted"}, "properties": map[string]any{"deleted": map[string]any{"type": "integer"}}},
		}},
	}
}
