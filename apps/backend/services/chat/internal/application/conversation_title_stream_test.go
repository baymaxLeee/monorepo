package application

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func TestSessionTitlesSurviveMissedStreamAndPreserveExplicitNames(t *testing.T) {
	service := NewService(&sagaRepositoryStub{}, sessionhost.Host{Runtime: &sagaRuntimeStub{do: func(sessionhost.RuntimeRequest) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"first":"测试所有工具","empty":null}`)),
		}, nil
	}}})
	items := []ConversationSummary{{RuntimeSessionID: "first"}, {RuntimeSessionID: "empty"}, {RuntimeSessionID: "custom", Title: "新对话"}}
	if err := service.resolveTitles(t.Context(), AuthContext{}, items); err != nil {
		t.Fatal(err)
	}
	if items[0].Title != "测试所有工具" || items[1].Title != "新对话" || items[2].Title != "新对话" {
		t.Fatalf("titles = %+v", items)
	}
	detail := ProjectConversation(Conversation{Title: "我的标题"}, map[string]any{"title": "测试所有工具"})
	if detail["title"] != "我的标题" || detail["has_custom_title"] != true {
		t.Fatalf("detail = %+v", detail)
	}
}
