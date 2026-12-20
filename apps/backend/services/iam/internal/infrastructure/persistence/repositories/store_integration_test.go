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
	"github.com/example/monorepo/iam/internal/infrastructure/security"
	"github.com/example/monorepo/iam/internal/infrastructure/securityadapter"
)

type failingSigner struct{ securityadapter.Service }

func (failingSigner) SignAccessToken(string, application.TokenClaims) (string, error) {
	return "", errors.New("test signing failure")
}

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
	t.Run("session renewal requires an enabled account in the original workspace", func(t *testing.T) {
		roles := application.NewWorkspaceService(store, application.WorkspaceConfig{}, securityadapter.Service{})
		if role, err := roles.ResolveWorkspaceRole(ctx, tenant.ID, space.ID, owner.ID); err != nil || role != "workspace_admin" {
			t.Fatalf("owner role = %q, %v", role, err)
		}
		if _, err := roles.ResolveWorkspaceRole(ctx, application.NewID(), space.ID, owner.ID); !errors.Is(err, application.ErrStoreNotActiveMember) {
			t.Fatalf("wrong tenant: %v", err)
		}
		disabled := owner
		disabled.ID, disabled.Account, disabled.Email, disabled.EmailNormalized = application.NewID(), application.NewID(), application.NewID(), application.NewID()
		disabled.DisabledAt = &now
		if err := store.CreateUserWithMembership(ctx, disabled, "hash", space.ID, space.ID, "member", "active"); err != nil {
			t.Fatal(err)
		}
		if _, err := roles.ResolveWorkspaceRole(ctx, tenant.ID, space.ID, disabled.ID); !errors.Is(err, application.ErrStoreNotActiveMember) {
			t.Fatalf("disabled account: %v", err)
		}
	})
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
	token := application.RefreshToken{ID: application.NewID(), TokenHash: application.NewID(), ExpiresAt: now.Add(time.Hour), CreatedAt: now}
	if err := store.CreateLogin(ctx, application.LoginSession{ID: application.NewID(), User: owner, ActiveWorkspaceID: &space.ID}, token); err != nil {
		t.Fatal(err)
	}
	t.Run("Native delegation", func(t *testing.T) {
		cfg := application.AuthConfig{AccessTokenSecret: "fixture", AccessTokenTTL: time.Minute, RefreshTokenTTL: time.Hour}
		auth := application.NewAuthService(store, cfg, securityadapter.Service{})
		unavailable := application.NewAuthService(store, cfg, failingSigner{})
		meta := application.RequestMeta{}
		webSession, browser, _, err := auth.IssueSession(ctx, owner, meta)
		if err != nil {
			t.Fatal(err)
		}
		claims := func(token string) security.Claims {
			c, err := security.VerifyAccessToken("fixture", token, time.Now())
			if err != nil || c.LoginID == "" || c.TokenID == "" {
				t.Fatalf("invalid sign-in claims: %v", err)
			}
			return c
		}
		web := claims(webSession.AccessToken)
		const redirect = "http://127.0.0.1:54321/auth/callback"
		verifier := strings.Repeat("x", 86)
		sum := sha256.Sum256([]byte(verifier))
		challenge := base64.RawURLEncoding.EncodeToString(sum[:])
		for _, pair := range [][2]string{{user.ID, space.ID}, {owner.ID, missingSpace}} {
			if _, err := auth.AuthorizeNative(ctx, web.LoginID, pair[0], pair[1], browser, challenge, redirect); err == nil {
				t.Fatal("accepted mismatched principal")
			}
		}
		code, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, browser, challenge, redirect)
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
		if _, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, browser, challenge, "https://example.test"); err == nil {
			t.Fatal("accepted remote redirect")
		}
		if err := store.CreateUserWithMembership(ctx, user, "hash", space.ID, space.ID, "member", "active"); err != nil {
			t.Fatal(err)
		}
		memberSession, memberCookie, _, err := auth.IssueSession(ctx, user, meta)
		if err != nil {
			t.Fatal(err)
		}
		memberCode, err := auth.AuthorizeNative(ctx, claims(memberSession.AccessToken).LoginID, user.ID, space.ID, memberCookie, challenge, redirect)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.EnsureWorkspaceMember(ctx, space.ID, user.ID, "member", "pending"); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.ExchangeNative(ctx, memberCode, verifier, redirect, meta); err == nil {
			t.Fatal("issued a native session after membership was revoked")
		}
		if _, err := auth.AuthorizeNative(ctx, claims(memberSession.AccessToken).LoginID, user.ID, space.ID, memberCookie, challenge, redirect); err == nil {
			t.Fatal("granted native login to an inactive member")
		}
		second, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, browser, challenge, redirect)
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
		if _, leaked, _, err := unavailable.ExchangeNative(ctx, code, verifier, redirect, meta); err == nil || leaked != "" {
			t.Fatal("signing failure issued a native credential")
		}
		session, native, _, err := auth.ExchangeNative(ctx, code, verifier, redirect, meta)
		if err != nil || session.User.ID != owner.ID || session.User.ActiveWorkspace == nil || session.User.ActiveWorkspace.WorkspaceID != space.ID || native == browser {
			t.Fatalf("exchange failed: %v", err)
		}
		if _, _, _, err := auth.ExchangeNative(ctx, code, verifier, redirect, meta); err == nil {
			t.Fatal("replayed code")
		}
		device, otherDevice, _, err := auth.IssueSession(ctx, owner, meta)
		if err != nil {
			t.Fatal(err)
		}
		local := claims(session.AccessToken)
		if local.LoginID != web.LoginID || local.TokenID == web.TokenID {
			t.Fatal("login must match but bearers must be distinct")
		}
		if _, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, native, challenge, redirect); err == nil {
			t.Fatal("native credential delegated to another client")
		}
		if _, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, otherDevice, challenge, redirect); err == nil {
			t.Fatal("accepted cookie from another login")
		}
		_, webNext, _, err := auth.Refresh(ctx, browser, meta)
		if err != nil {
			t.Fatal("lost browser session", err)
		}
		if _, leaked, _, err := unavailable.Refresh(ctx, native, meta); err == nil || leaked != "" {
			t.Fatal("signing failure issued a rotated credential")
		}
		_, nativeNext, _, err := auth.Refresh(ctx, native, meta)
		if err != nil {
			t.Fatal("lost native session", err)
		}
		replay, original, _, err := auth.IssueSession(ctx, owner, meta)
		if err != nil {
			t.Fatal(err)
		}
		_, successor, _, err := auth.Refresh(ctx, original, meta)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.Refresh(ctx, original, meta); !errors.Is(err, application.ErrInvalidRefreshToken) {
			t.Fatal("reused a rotated credential", err)
		}
		if _, _, _, err := auth.Refresh(ctx, successor, meta); !errors.Is(err, application.ErrInvalidRefreshToken) {
			t.Fatal("successor survived refresh token reuse", err)
		}
		if ok, err := store.LoginActive(ctx, claims(replay.AccessToken).LoginID, owner.ID); err != nil || ok {
			t.Fatal("replayed login survived", err)
		}
		pending, err := auth.AuthorizeNative(ctx, web.LoginID, owner.ID, space.ID, webNext, challenge, redirect)
		if err != nil {
			t.Fatal(err)
		}
		if err := auth.Logout(ctx, webNext); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.Refresh(ctx, nativeNext, meta); !errors.Is(err, application.ErrInvalidRefreshToken) {
			t.Fatalf("native refresh survived browser logout: %v", err)
		}
		if _, _, _, err := auth.ExchangeNative(ctx, pending, verifier, redirect, meta); !errors.Is(err, application.ErrInvalidRefreshToken) {
			t.Fatalf("pending grant survived browser logout: %v", err)
		}
		if ok, err := store.LoginActive(ctx, local.LoginID, owner.ID); err != nil || ok {
			t.Fatalf("login still active: %v", err)
		}
		otherCode, err := auth.AuthorizeNative(ctx, claims(device.AccessToken).LoginID, owner.ID, space.ID, otherDevice, challenge, redirect)
		if err != nil {
			t.Fatal(err)
		}
		_, otherNative, _, err := auth.ExchangeNative(ctx, otherCode, verifier, redirect, meta)
		if err != nil {
			t.Fatal(err)
		}
		_, otherNext, _, err := auth.Refresh(ctx, otherDevice, meta)
		if err != nil {
			t.Fatal("unrelated sign-in was revoked", err)
		}
		if err := auth.Logout(ctx, otherNative); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := auth.Refresh(ctx, otherNext, meta); !errors.Is(err, application.ErrInvalidRefreshToken) {
			t.Fatal("browser survived native logout", err)
		}
	})
	var results [2]error
	var wg sync.WaitGroup
	for i := range results {
		wg.Go(func() {
			next := application.RefreshToken{ID: application.NewID(), TokenHash: application.NewID(), ExpiresAt: now.Add(time.Hour), CreatedAt: now}
			session, err := store.RotateRefreshToken(ctx, token.TokenHash, next, nil)
			results[i] = err
			if err == nil && (session.User.ID != owner.ID || session.ActiveWorkspaceID == nil || *session.ActiveWorkspaceID != space.ID) {
				t.Errorf("lost user or active workspace")
			}
		})
	}
	wg.Wait()
	if !(results[0] == nil && errors.Is(results[1], application.ErrStoreRefreshReplay) || results[1] == nil && errors.Is(results[0], application.ErrStoreRefreshReplay)) {
		t.Fatalf("rotation results: %v", results)
	}
}
