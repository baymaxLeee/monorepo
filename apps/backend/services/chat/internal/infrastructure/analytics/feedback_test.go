package analytics

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFeedbackWriterIncludesBoundedClickHouseError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.WriteHeader(http.StatusBadRequest)
		_, _ = response.Write([]byte("DB::Exception: feedback_events has an incompatible schema" + strings.Repeat("x", 8192)))
	}))
	defer server.Close()

	writer, err := NewFeedbackWriter(server.URL, "secret")
	if err != nil {
		t.Fatal(err)
	}
	err = writer.Write(context.Background(), []string{`{"version":1}`})
	if err == nil || !strings.Contains(err.Error(), "incompatible schema") {
		t.Fatalf("error = %v, want ClickHouse response detail", err)
	}
	if len(err.Error()) > 4200 {
		t.Fatalf("error length = %d, want bounded response detail", len(err.Error()))
	}
}
