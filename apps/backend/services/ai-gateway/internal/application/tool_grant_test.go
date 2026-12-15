package application

import (
	"context"
	"testing"
	"time"
)

type grantTestCipher struct{}

func (grantTestCipher) Encrypt(value string) (string, error) { return value, nil }
func (grantTestCipher) Decrypt(value string) (string, error) { return value, nil }
func TestToolGrantSeparation(t *testing.T) {
	t.Parallel()
	s := ProviderService{Keys: grantTestCipher{}}
	now := time.Unix(1000, 0)
	actor := Actor{UserID: "u", TenantID: "t", WorkspaceID: "w"}
	if _, err := s.IssueToolGrant(Actor{UserID: "u"}, now); err == nil {
		t.Fatal("accepted missing scope")
	}
	grant, err := s.IssueToolGrant(actor, now)
	if err != nil {
		t.Fatal(err)
	}
	resolved, err := s.ResolveToolGrant(grant, now)
	if err != nil || resolved.UserID != "u" || resolved.TenantID != "t" || resolved.WorkspaceID != "w" {
		t.Fatal("wrong principal")
	}
	if _, err = s.ResolveToolGrant(grant, now.Add(time.Hour)); err == nil {
		t.Fatal("expired grant was accepted")
	}
	if _, _, err = s.ResolveGrant(context.Background(), grant, now); err == nil {
		t.Fatal("tool grant authorized a model call")
	}
}
