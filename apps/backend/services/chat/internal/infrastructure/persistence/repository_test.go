package persistence

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/example/monorepo/chat/internal/application"
)

func TestConversationIntentRequiresSameOperationAndFingerprint(t *testing.T) {
	intent := application.ConversationIntent{
		Operation:         application.ConversationCreate,
		CreateFingerprint: "current",
	}
	if !conversationIntentMatches(application.Conversation{Operation: intent.Operation, CreateFingerprint: intent.CreateFingerprint}, intent) {
		t.Fatal("same intent must match")
	}
	for _, existing := range []application.Conversation{
		{Operation: application.ConversationCreate, CreateFingerprint: "other"},
		{Operation: application.ConversationFork, CreateFingerprint: "current"},
	} {
		if conversationIntentMatches(existing, intent) {
			t.Fatalf("unexpected intent match: %#v", existing)
		}
	}
}

func TestRecentConversationCursorWithTiedTimestamps(t *testing.T) {
	url := os.Getenv("CHAT_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires migrated PostgreSQL")
	}
	repo, err := Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(repo.Close)
	scopeID, err := conversationID()
	if err != nil {
		t.Fatal(err)
	}
	scope := application.AuthContext{TenantID: scopeID, UserID: "reader", WorkspaceID: "workspace"}
	t.Cleanup(func() {
		if _, err := repo.pool.Exec(context.Background(), "DELETE FROM conversations WHERE tenant_id=$1", scopeID); err != nil {
			t.Error(err)
		}
	})
	_, err = repo.pool.Exec(t.Context(), `INSERT INTO conversations(id,state,operation,runtime_session_id,create_request_id,create_fingerprint,runtime_request,user_id,tenant_id,workspace_id,title,plugin_bindings_source,next_attempt_at,created_at,updated_at)
 SELECT md5($1::text||n), 'ready','create',md5($1::text||n),md5($1::text||n),'test','{}',CASE WHEN n=45 THEN 'other' ELSE 'reader' END,$1,'workspace',n::text,'none',now(),now(),TIMESTAMPTZ '2026-01-01 00:00:01.123456Z' FROM generate_series(1,45) n`, scopeID)
	if err != nil {
		t.Fatal(err)
	}
	var oldID string
	err = repo.pool.QueryRow(t.Context(), `INSERT INTO conversations(id,state,operation,runtime_session_id,create_request_id,create_fingerprint,runtime_request,user_id,tenant_id,workspace_id,title,plugin_bindings_source,plugin_selections_json,next_attempt_at,created_at,updated_at)
 VALUES(md5($1::text),'ready','create',md5($1::text),md5($1::text),'legacy','{}','reader',$1,'workspace','legacy','trusted-canvas-host','[{"plugin_id":"canvas@platform","bindings":{"project_id":"p","canvas_id":"c"}}]',now(),now(),now()) RETURNING id`, scopeID).Scan(&oldID)
	if err != nil {
		t.Fatal(err)
	}
	if old, err := repo.Get(t.Context(), scope, oldID); err != nil || old != nil {
		t.Fatalf("legacy canvas visible: %v, %v", old, err)
	}
	if _, err := repo.StepProviderOwner(t.Context(), oldID); err == nil {
		t.Fatal("legacy canvas authorized renewal")
	}
	service := application.NewService(repo, nil)
	first, err := service.List(t.Context(), scope, "")
	if err != nil || len(first.Items) != 40 || first.NextCursor == nil {
		t.Fatalf("first page %d, %v", len(first.Items), err)
	}
	// A deleted boundary remains a valid keyset anchor.
	if _, err = repo.pool.Exec(t.Context(), "DELETE FROM conversations WHERE tenant_id=$1 AND id=$2", scopeID, first.Items[39].ID); err != nil {
		t.Fatal(err)
	}
	last, err := service.List(t.Context(), scope, *first.NextCursor)
	if err != nil || len(last.Items) != 4 || last.NextCursor != nil {
		t.Fatalf("last page %d, %v", len(last.Items), err)
	}
	rows := append(first.Items, last.Items...)
	for i, row := range rows {
		if row.Title == "45" || (i > 0 && rows[i-1].ID <= row.ID) {
			t.Fatalf("invalid order or scope at %d", i)
		}
	}
	resumed := last.Items[len(last.Items)-1]
	admitted := resumed.UpdatedAt.Add(time.Hour)
	for _, at := range []time.Time{admitted, admitted.Add(-time.Minute)} {
		if err := repo.RecordActivity(t.Context(), scope, resumed.ID, at); err != nil {
			t.Fatal(err)
		}
	}
	refreshed, err := service.List(t.Context(), scope, "")
	if err != nil || refreshed.Items[0].ID != resumed.ID || !refreshed.Items[0].UpdatedAt.Equal(admitted) {
		t.Fatalf("newly active conversation is not first at its admission time: %v", err)
	}
	if _, err := service.List(t.Context(), scope, "not-a-cursor"); err == nil {
		t.Fatal("expected invalid cursor to be rejected")
	}
}
