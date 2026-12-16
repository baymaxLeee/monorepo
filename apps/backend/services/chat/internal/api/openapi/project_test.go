package openapi

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"testing"

	"github.com/example/monorepo/inner-api-go/sessionhost"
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
	if !reflect.DeepEqual(operation, sessionhost.ProjectRuntimeContract(runtimeOperation)) {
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
		if !reflect.DeepEqual(schemas[name], sessionhost.ProjectRuntimeContract(runtimeSchemas[name])) {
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
	if !reflect.DeepEqual(properties["interaction_bindings"], sessionhost.ProjectRuntimeContract(runtimeBinding)) {
		t.Fatal("ConversationDetail interaction_bindings is not an exact Runtime projection")
	}
	stream := object(object(paths["/conversations/{conversation_id}/agents/stream"])["get"])
	parameters := array(stream["parameters"])
	if len(parameters) != 1 || object(parameters[0])["name"] != "conversation_id" {
		t.Fatalf("delegated stream must have one root conversation parameter, got %v", parameters)
	}
}

func TestForkProjectsProductIdentityAndRequiresRequestID(t *testing.T) {
	doc, err := ProjectFile("../../../../../../../schemas/openapi/runtime-server.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract map[string]any
	if err := json.Unmarshal(doc, &contract); err != nil {
		t.Fatal(err)
	}
	path := object(object(contract["paths"])["/conversations/{conversation_id}/forks"])
	operation := object(path["post"])
	schema := func(contentOwner any) map[string]any {
		content := object(object(contentOwner)["content"])
		return object(object(content["application/json"])["schema"])
	}
	body := schema(operation["requestBody"])
	if !slices.Contains(array(body["required"]), "request_id") {
		t.Fatal("fork must require the caller's durable request identity")
	}
	response := schema(object(operation["responses"])["201"])
	fields := object(response["properties"])
	required := array(response["required"])
	if fields["source_session_id"] != nil || slices.Contains(required, "source_session_id") {
		t.Fatal("fork returned a Runtime identifier instead of the source conversation")
	}
	for _, field := range []string{"id", "source_conversation_id", "source_message_id"} {
		if fields[field] == nil || !slices.Contains(required, any(field)) {
			t.Fatalf("fork does not declare %s", field)
		}
	}
}
