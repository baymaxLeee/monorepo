package repositories

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/example/monorepo/iam/internal/application"
	"github.com/example/monorepo/iam/internal/infrastructure/securityadapter"
)

// Run against an isolated database with the IAM migrations applied.
func TestPostgresRotationAndMembership(t *testing.T) {
	url := os.Getenv("IAM_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("IAM_TEST_DATABASE_URL is required for the PostgreSQL integration test")
	}
	ctx := context.Background()
	store, err := Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Close)
	now := time.Now().UTC()
	owner := application.User{ID: application.NewID(), Account: application.NewID(), Email: application.NewID(), EmailNormalized: application.NewID(), DisplayName: "Owner", CreatedAt: now, UpdatedAt: now}
	tenant := application.Tenant{ID: application.NewID(), Name: "tenant", Slug: application.NewID(), CreatedAt: now, UpdatedAt: now}
	space := application.Workspace{ID: application.NewID(), TenantID: tenant.ID, OwnerUserID: owner.ID, Name: "workspace", Slug: application.NewID(), JoinPolicy: "approval", CreatedAt: now, UpdatedAt: now}
	err = store.inTx(ctx, func(tx *Store) error {
		if err := tx.CreateTenant(ctx, tenant); err != nil {
			return err
		}
		if err := tx.createAccount(ctx, owner, "hash"); err != nil {
			return err
		}
		return tx.CreateWorkspaceWithOwner(ctx, space, owner.ID)
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetMemberRole(ctx, space.ID, owner.ID, "member"); !errors.Is(err, ErrInvariant) {
		t.Fatalf("owner demotion: %v", err)
	}
	missingSpace := application.NewID()
	user := owner
	user.ID, user.Account, user.Email, user.EmailNormalized = application.NewID(), application.NewID(), application.NewID(), application.NewID()
	if err := store.CreateRegisteredUser(ctx, user, "hash", space.ID, missingSpace); err == nil {
		t.Fatal("registered user with missing target workspace")
	}
	if exists, err := store.UserExistsByAccount(ctx, user.Account); err != nil || exists {
		t.Fatalf("registration rollback: exists=%v err=%v", exists, err)
	}
	token := application.RefreshToken{ID: application.NewID(), UserID: owner.ID, TokenHash: application.NewID(), ActiveWorkspaceID: &space.ID, ExpiresAt: now.Add(time.Hour), CreatedAt: now}
	if err := store.CreateRefreshToken(ctx, token); err != nil {
		t.Fatal(err)
	}
	t.Run("Native delegation", func(t *testing.T) {
		auth := application.NewAuthService(store, application.AuthConfig{AccessTokenSecret: "fixture", AccessTokenTTL: time.Minute, RefreshTokenTTL: time.Hour}, securityadapter.Service{})
		meta := application.RequestMeta{}
		_, browser, _, err := auth.IssueSession(ctx, owner, meta)
		if err != nil {
			t.Fatal(err)
		}
		const redirect = "http://127.0.0.1:54321/auth/callback"
		verifier := strings.Repeat("x", 86)
		sum := sha256.Sum256([]byte(verifier))
		challenge := base64.RawURLEncoding.EncodeToString(sum[:])
		for _, pair := range [][2]string{{user.ID, space.ID}, {owner.ID, missingSpace}} {
			if _, err := auth.AuthorizeNative(ctx, pair[0], pair[1], browser, challenge, redirect, meta); err == nil {
				t.Fatal("accepted mismatched principal")
			}
		}
		code, err := auth.AuthorizeNative(ctx, owner.ID, space.ID, browser, challenge, redirect, meta)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.Refresh(ctx, code+"."+challenge+"."+redirect, meta); err == nil {
			t.Fatal("accepted a grant as a refresh token")
		}
		if _, _, _, err := auth.ExchangeNative(ctx, code, strings.Repeat("y", 86), redirect, meta); err == nil {
			t.Fatal("accepted wrong verifier")
		}
		if _, _, _, err := auth.ExchangeNative(ctx, code, verifier, "http://127.0.0.1:54322/auth/callback", meta); err == nil {
			t.Fatal("accepted another redirect")
		}
		if _, err := auth.AuthorizeNative(ctx, owner.ID, space.ID, browser, challenge, "https://example.test", meta); err == nil {
			t.Fatal("accepted remote redirect")
		}
		if err := store.CreateUserWithMembership(ctx, user, "hash", space.ID, space.ID, "member", "active"); err != nil {
			t.Fatal(err)
		}
		_, memberCookie, _, err := auth.IssueSession(ctx, user, meta)
		if err != nil {
			t.Fatal(err)
		}
		memberCode, err := auth.AuthorizeNative(ctx, user.ID, space.ID, memberCookie, challenge, redirect, meta)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.EnsureWorkspaceMember(ctx, space.ID, user.ID, "member", "pending"); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.ExchangeNative(ctx, memberCode, verifier, redirect, meta); err == nil {
			t.Fatal("issued a native session after membership was revoked")
		}
		if _, err := auth.AuthorizeNative(ctx, user.ID, space.ID, memberCookie, challenge, redirect, meta); err == nil {
			t.Fatal("granted native login to an inactive member")
		}
		second, err := auth.AuthorizeNative(ctx, owner.ID, space.ID, browser, challenge, redirect, meta)
		if err != nil {
			t.Fatal(err)
		}
		var exchanges [2]error
		var concurrent sync.WaitGroup
		for i := range exchanges {
			concurrent.Go(func() {
				_, _, _, exchanges[i] = auth.ExchangeNative(ctx, second, verifier, redirect, meta)
			})
		}
		concurrent.Wait()
		if (exchanges[0] == nil) == (exchanges[1] == nil) {
			t.Fatalf("expected exactly one successful grant exchange: %v", exchanges)
		}
		session, native, _, err := auth.ExchangeNative(ctx, code, verifier, redirect, meta)
		if err != nil || session.User.ID != owner.ID || session.User.ActiveWorkspace == nil || session.User.ActiveWorkspace.WorkspaceID != space.ID || native == browser {
			t.Fatalf("exchange failed: %v", err)
		}
		if _, _, _, err := auth.ExchangeNative(ctx, code, verifier, redirect, meta); err == nil {
			t.Fatal("replayed code")
		}
		if _, _, _, err := auth.Refresh(ctx, browser, meta); err != nil {
			t.Fatal("lost browser session", err)
		}
		if _, _, _, err := auth.Refresh(ctx, native, meta); err != nil {
			t.Fatal("lost native session", err)
		}
	})
	var results [2]error
	var wg sync.WaitGroup
	for i := range results {
		wg.Go(func() {
			next := application.RefreshToken{ID: application.NewID(), TokenHash: application.NewID(), ExpiresAt: now.Add(time.Hour), CreatedAt: now}
			user, workspace, err := store.RotateRefreshToken(ctx, token.TokenHash, next)
			results[i] = err
			if err == nil && (user.ID != owner.ID || workspace == nil || *workspace != space.ID) {
				t.Errorf("lost user or active workspace")
			}
		})
	}
	wg.Wait()
	if !(results[0] == nil && errors.Is(results[1], ErrNotFound) || results[1] == nil && errors.Is(results[0], ErrNotFound)) {
		t.Fatalf("rotation results: %v", results)
	}
}
