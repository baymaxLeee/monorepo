package openapi

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"testing"
)

func TestProjectionMatchesPublishedChatContract(t *testing.T) {
	runtimeDocument, err := os.ReadFile("../../../../../../../schemas/openapi/runtime-server.json")
	if err != nil {
		t.Fatal(err)
	}
	chatDocument, err := os.ReadFile("../../../../../../../schemas/openapi/chat-server.json")
	if err != nil {
		t.Fatal(err)
	}
	projected, err := Project(runtimeDocument)
	if err != nil {
		t.Fatal(err)
	}
	var got, want any
	if err := json.Unmarshal(projected, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(chatDocument, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("Go Chat OpenAPI projection differs from schemas/openapi/chat-server.json")
	}
}

func TestProjectionPublishesInteractionTransport(t *testing.T) {
	runtimeDocument, err := os.ReadFile("../../../../../../../schemas/openapi/runtime-server.json")
	if err != nil {
		t.Fatal(err)
	}
	var runtimeContract map[string]any
	if err := json.Unmarshal(runtimeDocument, &runtimeContract); err != nil {
		t.Fatal(err)
	}
	runtimePaths := object(runtimeContract["paths"])
	runtimeOperation := object(object(runtimePaths["/v1/sessions/{session_id}/interactions/{interaction_id}/responses"])["post"])
	if len(runtimeOperation) == 0 {
		t.Fatal("Runtime OpenAPI does not own the structured Interaction response operation")
	}
	runtimeSchemas := object(object(runtimeContract["components"])["schemas"])
	for _, name := range []string{
		"InteractionApprovalOptions",
		"InteractionPresentationBinding",
		"InteractionResponseInput",
		"InteractionResponseResult",
		"InteractionResponseValue",
	} {
		if _, ok := runtimeSchemas[name]; !ok {
			t.Fatalf("Runtime OpenAPI does not own %s", name)
		}
	}
	runtimeDetail := object(runtimeSchemas["SessionDetail"])
	if !slices.Contains(array(runtimeDetail["required"]), "interaction_bindings") {
		t.Fatal("Runtime SessionDetail does not require interaction_bindings")
	}
	runtimeBinding, ok := object(runtimeDetail["properties"])["interaction_bindings"]
	if !ok {
		t.Fatal("Runtime SessionDetail interaction_bindings schema is missing")
	}

	projected, err := Project(runtimeDocument)
	if err != nil {
		t.Fatal(err)
	}
	var contract map[string]any
	if err := json.Unmarshal(projected, &contract); err != nil {
		t.Fatal(err)
	}
	paths := object(contract["paths"])
	for path, item := range paths {
		for _, raw := range object(item) {
			for _, parameter := range array(object(raw)["parameters"]) {
				if object(parameter)["name"] == "X-Authenticated-User-ID" {
					t.Fatalf("Chat exposes its internal Runtime identity header on %s", path)
				}
			}
		}
	}
	operation := object(object(paths["/conversations/{conversation_id}/interactions/{interaction_id}/responses"])["post"])
	if len(operation) == 0 {
		t.Fatal("structured conversation Interaction response operation is missing")
	}
	if !reflect.DeepEqual(operation, projectRuntimeContract(runtimeOperation)) {
		t.Fatal("Chat Interaction response operation is not an exact Runtime projection")
	}
	schemas := object(object(contract["components"])["schemas"])
	for _, name := range []string{
		"InteractionApprovalOptions",
		"InteractionPresentationBinding",
		"InteractionResponseInput",
		"InteractionResponseResult",
		"InteractionResponseValue",
	} {
		if !reflect.DeepEqual(schemas[name], projectRuntimeContract(runtimeSchemas[name])) {
			t.Fatalf("Chat %s is not an exact Runtime projection", name)
		}
	}
	detail := object(schemas["ConversationDetail"])
	if !slices.Contains(array(detail["required"]), "interaction_bindings") {
		t.Fatal("ConversationDetail does not require Runtime interaction_bindings")
	}
	properties := object(detail["properties"])
	if _, ok := properties["interaction_bindings"]; !ok {
		t.Fatal("ConversationDetail interaction_bindings schema is missing")
	}
	if !reflect.DeepEqual(properties["interaction_bindings"], projectRuntimeContract(runtimeBinding)) {
		t.Fatal("ConversationDetail interaction_bindings is not an exact Runtime projection")
	}
	stream := object(object(paths["/conversations/{conversation_id}/agents/tasks/{task_id}/stream"])["get"])
	parameterNames := make([]string, 0)
	for _, parameter := range array(stream["parameters"]) {
		parameterNames = append(parameterNames, object(parameter)["name"].(string))
	}
	if !slices.Contains(parameterNames, "parent_session_id") || slices.Contains(parameterNames, "parent_conversation_id") {
		t.Fatalf("delegated stream must preserve Runtime parent_session_id, got %v", parameterNames)
	}
}
