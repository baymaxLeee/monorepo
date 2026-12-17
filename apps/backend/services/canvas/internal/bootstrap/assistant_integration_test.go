//go:build integration

package bootstrap_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/example/monorepo/canvas/internal/api/openapi"
	"github.com/example/monorepo/canvas/internal/application/assistant"
	"github.com/example/monorepo/canvas/internal/application/projectaccess"
	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvas"
	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type assistantAccess struct{}

func (assistantAccess) Check(_ context.Context, _ string, _ *string, user, _ string, _ projectaccess.Access) error {
	if user != "first" && user != "second" {
		return projectaccess.ErrForbidden
	}
	return nil
}

type assistantRuntime struct {
	sessionhost.TurnCapabilityResolver
	attempts atomic.Int32
	probe    func()
	id       string
}

func (*assistantRuntime) ResolveProvider(context.Context, sessionhost.AuthContext, *string) (sessionhost.RuntimeProviderCapability, error) {
	return sessionhost.RuntimeProviderCapability{ID: "provider", Model: "model", AccessToken: "secret"}, nil
}

func (a *assistantRuntime) Do(_ context.Context, r sessionhost.RuntimeRequest) (*http.Response, error) {
	if r.Method == "POST" {
		a.probe()
		var input map[string]any
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			return nil, err
		}
		id := input["request_id"].(string)
		if a.attempts.Add(1) == 1 {
			a.id = id
			return nil, errors.New("lost response")
		}
		if id != a.id || input["authorization_mode"] != "full-access" {
			return nil, errors.New("reservation changed")
		}
	} else if r.Path != "/v1/sessions/"+a.id {
		return nil, errors.New("different session")
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(fmt.Sprintf(`{"id":%q,"messages":[{"id":"saved"}]}`, a.id)))}, nil
}

func TestSharedAssistant(t *testing.T) {
	ctx := context.Background()
	db, err := pgxpool.New(ctx, os.Getenv("CANVAS_STREAM_TEST_DSN"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	project, id := uuid.NewString(), uuid.NewString()
	if _, err = db.Exec(ctx, `INSERT INTO projects(id,tenant_id,workspace_id,name,created_by,created_at,updated_at,deleted_at) VALUES($1,'tenant','workspace','test','first',now(),now(),0)`, project); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, "DELETE FROM projects WHERE id=$1", project)
	if _, err = db.Exec(ctx, `INSERT INTO canvases(id,project_id,tenant_id,workspace_id,name,created_by,created_at,updated_at,deleted_at) VALUES($1,$2,'tenant','workspace','test','first',now(),now(),0)`, id, project); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, "DELETE FROM canvases WHERE id=$1", id)
	runtime := &assistantRuntime{probe: func() {
		var session string
		// The external request must not hold the reservation lock.
		if e := db.QueryRow(ctx, "SELECT session_id FROM canvas_assistant_sessions WHERE canvas_id=$1 FOR UPDATE NOWAIT", id).Scan(&session); e != nil {
			t.Errorf("reservation locked during Runtime call: %v", e)
		}
	}}
	mux := http.NewServeMux()
	host := sessionhost.Host{Runtime: runtime, Capabilities: runtime}
	openapi.RegisterAssistant(mux, assistant.Service{Store: canvas.NewRepository(transaction.New(db)), Access: assistantAccess{}, Sessions: host, Capabilities: host.Capabilities}, host, "runtime-token")
	path := "/projects/" + project + "/canvases/" + id + "/assistant"
	send := func(user, method, url, body string, status int) string {
		r := httptest.NewRequest(method, url, strings.NewReader(body))
		r.Header.Set("X-Auth-Tenant-ID", "tenant")
		r.Header.Set("X-Auth-Workspace-ID", "workspace")
		r.Header.Set("X-Auth-User-ID", user)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("%s %s returned %d: %s", method, url, w.Code, w.Body)
		}
		return strings.TrimSpace(w.Body.String())
	}
	if send("first", "GET", path, "", 200) != "{}" {
		t.Fatal("read created a session")
	}
	send("stranger", "POST", path, "{}", 404)
	send("first", "POST", path, `{"authorization_mode":"full-access"}`, 500)
	if send("second", "GET", path, "", 200) != "{}" {
		t.Fatal("exposed incomplete session")
	}
	var frozen string
	if err = db.QueryRow(ctx, "SELECT creation::text FROM canvas_assistant_sessions WHERE canvas_id=$1", id).Scan(&frozen); err != nil || strings.Contains(frozen, "secret") {
		t.Fatal("missing or unsafe reservation")
	}
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			body := send([]string{"first", "second"}[i%2], "POST", path, "{}", 200)
			if body != fmt.Sprintf(`{"id":%q}`, runtime.id) {
				t.Errorf("unexpected binding %s", body)
			}
		})
	}
	wg.Wait()
	if runtime.attempts.Load() != 2 {
		t.Fatalf("runtime attempts: %d", runtime.attempts.Load())
	}
	detail := "/conversations/" + runtime.id
	if !strings.Contains(send("second", "GET", detail, "", 200), "saved") {
		t.Fatal("history unavailable")
	}
	send("stranger", "GET", detail, "", 404)
	send("first", "DELETE", detail, "", 405)
	send("first", "POST", detail+"/forks", "{}", 404)
	if _, err = db.Exec(ctx, "UPDATE canvases SET deleted_at=1 WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	send("first", "GET", detail, "", 404)
}
