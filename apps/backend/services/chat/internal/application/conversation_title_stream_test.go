package application

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type titleRepositoryStub struct {
	FeedbackRepository
	conversation Conversation
	updates      []string
}

func (*titleRepositoryStub) StepProviderOwner(context.Context, string) (AuthContext, error) {
	panic("unexpected step provider lookup")
}
func (*titleRepositoryStub) Ping(context.Context) error { return nil }
func (*titleRepositoryStub) Close()                     {}
func (*titleRepositoryStub) Reserve(context.Context, AuthContext, ConversationIntent) (Conversation, error) {
	return Conversation{}, nil
}
func (*titleRepositoryStub) BindRuntimeThread(context.Context, AuthContext, string, string) (Conversation, error) {
	return Conversation{}, nil
}
func (*titleRepositoryStub) RecordSagaFailure(context.Context, AuthContext, string, ConversationState, error) error {
	return nil
}
func (*titleRepositoryStub) List(context.Context, AuthContext) ([]Conversation, error) {
	return nil, nil
}
func (stub *titleRepositoryStub) Get(context.Context, AuthContext, string) (*Conversation, error) {
	value := stub.conversation
	return &value, nil
}
func (*titleRepositoryStub) UpdateTitle(context.Context, AuthContext, string, string) (*Conversation, error) {
	return nil, nil
}
func (stub *titleRepositoryStub) UpdateTitleIfDefault(_ context.Context, _ AuthContext, _ string, title string) (*Conversation, error) {
	if !isAutoNamableTitle(stub.conversation.Title) {
		return nil, nil
	}
	stub.conversation.Title = title
	stub.updates = append(stub.updates, title)
	value := stub.conversation
	return &value, nil
}
func (*titleRepositoryStub) BeginDelete(context.Context, AuthContext, string) (*Conversation, error) {
	return nil, nil
}
func (*titleRepositoryStub) CompleteDelete(context.Context, AuthContext, string, string) error {
	return nil
}

type titleRuntimeStub struct {
	response *http.Response
}

func (stub titleRuntimeStub) Do(_ context.Context, request RuntimeRequest) (*http.Response, error) {
	if request.Method == http.MethodGet {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"provider_id":"provider"}`)),
		}, nil
	}
	return stub.response, nil
}

type titleCapabilityResolverStub struct{}

func (titleCapabilityResolverStub) ResolveTurn(context.Context, AuthContext, *string, []ConversationPluginSelection) (TurnCapabilities, error) {
	return TurnCapabilities{}, nil
}
func (titleCapabilityResolverStub) ResolveProvider(context.Context, AuthContext, *string) (RuntimeProviderCapability, error) {
	return RuntimeProviderCapability{}, nil
}
func (titleCapabilityResolverStub) ResolveMedia(context.Context, AuthContext) (RuntimeMediaCapabilities, error) {
	return RuntimeMediaCapabilities{}, nil
}
func (titleCapabilityResolverStub) ResolvePlugins(context.Context, AuthContext, []ConversationPluginSelection) (map[string]any, error) {
	return map[string]any{}, nil
}

type chunkedReadCloser struct {
	chunks []string
}

func (reader *chunkedReadCloser) Read(target []byte) (int, error) {
	if len(reader.chunks) == 0 {
		return 0, io.EOF
	}
	chunk := reader.chunks[0]
	reader.chunks = reader.chunks[1:]
	return copy(target, chunk), nil
}

func (*chunkedReadCloser) Close() error { return nil }

func TestProxyConversationPersistsFirstStreamedTitleWithoutChangingSSE(t *testing.T) {
	payloadChunks := []string{
		"data: {\"type\":\"text-delta\",\"delta\":\"hello\"}\n\n",
		"data: {\"type\":\"data-conversation-",
		"title\",\"data\":{\"title\":\"迁移遗漏修复\"},\"transient\":true}\r\n\r\n",
		"data: {\"type\":\"data-conversation-title\",\"data\":{\"title\":\"不应重复\"},\"transient\":true}\n\n",
		"data: [DONE]\n\n",
	}
	payload := strings.Join(payloadChunks, "")
	repository := &titleRepositoryStub{conversation: Conversation{
		ID: "conversation", State: ConversationReady, Operation: ConversationCreate, RuntimeThreadID: "thread",
		UserID: "user", TenantID: "tenant", WorkspaceID: "workspace",
		Title: "新对话", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}}
	service := NewService(repository, titleRuntimeStub{response: &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       &chunkedReadCloser{chunks: append([]string(nil), payloadChunks...)},
	}}, titleCapabilityResolverStub{})

	response, err := service.ProxyConversation(
		context.Background(), AuthContext{UserID: "user", TenantID: "tenant", WorkspaceID: "workspace"},
		make(http.Header), http.MethodPost, "conversation", "/stream", "", strings.NewReader(`{}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != payload {
		t.Fatalf("SSE bytes changed: %q", string(got))
	}
	if len(repository.updates) != 1 || repository.updates[0] != "迁移遗漏修复" {
		t.Fatalf("title updates = %#v, want one generated title", repository.updates)
	}
}
