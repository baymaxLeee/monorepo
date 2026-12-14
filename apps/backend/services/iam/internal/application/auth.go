package application

import (
	"context"
	"crypto/rand"
	"encoding/base32"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/example/monorepo/iam/internal/application/contracts"
	"github.com/example/monorepo/iam/internal/domain"
)

type AuthService struct {
	store    Store
	cfg      AuthConfig
	security Security
}

func NewAuthService(store Store, cfg AuthConfig, security Security) *AuthService {
	return &AuthService{store: store, cfg: cfg, security: security}
}

func (s *AuthService) AccountAvailability(ctx context.Context, value string) (string, bool, error) {
	account := domain.NormalizeAccount(value)
	if !domain.ValidAccount(account) {
		return "", false, ErrInvalidAccount
	}
	exists, err := s.store.UserExistsByAccount(ctx, account)
	return account, !exists, err
}

func (s *AuthService) Register(ctx context.Context, req contracts.AuthRequest, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	req.Account = domain.NormalizeAccount(req.Account)
	req.Email = domain.NormalizeEmail(req.Email)
	workspaceID := strings.TrimSpace(req.WorkspaceID)
	if !domain.ValidAccount(req.Account) || !domain.ValidEmail(req.Email) || len(req.Password) < 6 {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidRegistration
	}
	if workspaceID != "" && workspaceID != s.cfg.GuestWorkspaceID {
		workspace, err := s.store.WorkspaceByID(ctx, workspaceID)
		if err == nil && (workspace.SystemManaged || workspace.JoinPolicy != "approval") {
			return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidWorkspace
		}
		if errors.Is(err, ErrStoreNotFound) {
			return contracts.AuthResponse{}, "", time.Time{}, ErrWorkspaceNotFound
		}
		if err != nil {
			return contracts.AuthResponse{}, "", time.Time{}, err
		}
	}
	displayName := strings.TrimSpace(req.DisplayName)
	if displayName == "" {
		displayName = req.Account
	}
	passwordHash, err := s.security.HashPassword(req.Password)
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	now := time.Now().UTC()
	user := User{
		ID:              NewID(),
		Account:         req.Account,
		Email:           req.Email,
		EmailNormalized: req.Email,
		DisplayName:     displayName,
		AvatarURL:       strings.TrimSpace(req.AvatarURL),
		Phone:           strings.TrimSpace(req.PhoneNumber),
		Locale:          domain.Fallback(req.Locale, "zh-CN"),
		Timezone:        domain.Fallback(req.Timezone, "Asia/Shanghai"),
		Theme:           "system",
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	if err := s.store.CreateRegisteredUser(ctx, user, passwordHash, s.cfg.GuestWorkspaceID, workspaceID); err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, ErrConflict
	}
	return s.IssueSession(ctx, user, meta)
}

func (s *AuthService) Login(ctx context.Context, req contracts.AuthRequest, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	user, passwordHash, err := s.store.UserByAccount(ctx, domain.NormalizeAccount(req.Account))
	if err != nil || !s.security.VerifyPassword(passwordHash, req.Password) {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidCredentials
	}
	_ = s.store.MarkLogin(ctx, user.ID)
	return s.IssueSession(ctx, user, meta)
}

var proofPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
var verifierPattern = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)
var loopbackPattern = regexp.MustCompile(`^http://127\.0\.0\.1:([1-9][0-9]{3,4})/auth/callback$`)

func validRedirect(uri string) bool {
	match := loopbackPattern.FindStringSubmatch(uri)
	if match == nil {
		return false
	}
	port, err := strconv.Atoi(match[1])
	return err == nil && port >= 1024 && port <= 65535
}

// The prefix is outside the refresh digest alphabet. A grant cannot be
// redeemed as a cookie, even with knowledge of both code and challenge.
const nativeGrantPrefix = ":"

func IsNativeGrantHash(hash string) bool {
	return strings.HasPrefix(hash, nativeGrantPrefix)
}

func (s *AuthService) grantHash(code, challenge, redirectURI string) string {
	return nativeGrantPrefix + s.security.DigestToken(code+"."+challenge+"."+redirectURI)
}

func (s *AuthService) AuthorizeNative(ctx context.Context, userID, workspaceID, cookie, challenge, redirectURI string, meta RequestMeta) (string, error) {
	if !validRedirect(redirectURI) || !proofPattern.MatchString(challenge) || userID == "" || workspaceID == "" || cookie == "" {
		return "", ErrInvalidCredentials
	}
	code, _, err := s.security.NewOpaqueToken()
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	grant := RefreshToken{
		ID: NewID(), UserID: userID, ActiveWorkspaceID: &workspaceID,
		TokenHash: s.grantHash(code, challenge, redirectURI), CreatedAt: now, ExpiresAt: now.Add(time.Minute),
		UserAgent: meta.UserAgent, IPAddress: meta.IPAddress,
	}
	if err = s.store.CreateNativeGrant(ctx, s.security.DigestToken(cookie), grant); err != nil {
		return "", err
	}
	return code, nil
}

func (s *AuthService) ExchangeNative(ctx context.Context, code, verifier, redirectURI string, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	if !proofPattern.MatchString(code) || !verifierPattern.MatchString(verifier) || !validRedirect(redirectURI) {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidCredentials
	}
	challenge := s.security.CodeChallenge(verifier)
	return s.rotate(ctx, s.grantHash(code, challenge, redirectURI), meta)
}

func (s *AuthService) Refresh(ctx context.Context, refreshToken string, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	return s.rotate(ctx, s.security.DigestToken(refreshToken), meta)
}

func (s *AuthService) rotate(ctx context.Context, hash string, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	plain, digest, err := s.security.NewOpaqueToken()
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	expiresAt := time.Now().UTC().Add(s.cfg.RefreshTokenTTL)
	next := RefreshToken{
		ID:        NewID(),
		TokenHash: digest,
		UserAgent: meta.UserAgent,
		IPAddress: meta.IPAddress,
		ExpiresAt: expiresAt,
		CreatedAt: time.Now().UTC(),
	}
	user, activeWorkspaceID, err := s.store.RotateRefreshToken(ctx, hash, next)
	if err != nil && !errors.Is(err, ErrStoreNotFound) {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidRefreshToken
	}
	response, err := s.AuthResponse(ctx, user, activeWorkspaceID)
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	return response, plain, expiresAt, nil
}

// SwitchActiveWorkspace rotates the session onto a different active workspace after
// verifying the caller has an active membership there.
func (s *AuthService) SwitchActiveWorkspace(ctx context.Context, refreshToken, workspaceID, expectedUserID string, meta RequestMeta, auditMeta AuditMeta) (contracts.AuthResponse, string, time.Time, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidWorkspace
	}
	plain, digest, err := s.security.NewOpaqueToken()
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	expiresAt := time.Now().UTC().Add(s.cfg.RefreshTokenTTL)
	next := RefreshToken{
		ID:        NewID(),
		TokenHash: digest,
		UserAgent: meta.UserAgent,
		IPAddress: meta.IPAddress,
		ExpiresAt: expiresAt,
		CreatedAt: time.Now().UTC(),
	}
	var user User
	err = mutateWithAudit(ctx, s.store, auditEntry{
		Action: "session.active_workspace.switch", Actor: expectedUserID, Target: expectedUserID,
		Workspace: workspaceID, After: map[string]any{"activeWorkspaceId": workspaceID}, Trace: auditMeta.TraceID,
	}, func(txStore Store) error {
		var rotateErr error
		user, rotateErr = txStore.RotateRefreshTokenToWorkspace(ctx, s.security.DigestToken(refreshToken), next, workspaceID, expectedUserID)
		return rotateErr
	})
	if errors.Is(err, ErrStoreNotActiveMember) {
		return contracts.AuthResponse{}, "", time.Time{}, ErrNotActiveMember
	}
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, ErrInvalidRefreshToken
	}
	response, err := s.AuthResponse(ctx, user, &workspaceID)
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	return response, plain, expiresAt, nil
}

func (s *AuthService) Logout(ctx context.Context, refreshToken string) error {
	if refreshToken != "" {
		return s.store.RevokeRefreshToken(ctx, s.security.DigestToken(refreshToken))
	}
	return nil
}

// Me reflects the current session's active workspace (from the access-token claim)
// plus the latest memberships — the waiting page polls it to observe approval.
func (s *AuthService) Me(ctx context.Context, userID, activeWorkspaceID string) (contracts.UserResponse, error) {
	user, err := s.store.UserByID(ctx, userID)
	if err != nil {
		return contracts.UserResponse{}, ErrInvalidSubject
	}
	var active *string
	if activeWorkspaceID != "" {
		active = &activeWorkspaceID
	}
	return s.buildUserResponse(ctx, user, active)
}

func (s *AuthService) Memberships(ctx context.Context, userID string) ([]contracts.Membership, error) {
	rows, err := s.store.ListUserMemberships(ctx, userID)
	if err != nil {
		return nil, err
	}
	return membershipsFromRows(rows), nil
}

func (s *AuthService) IssueSession(ctx context.Context, user User, meta RequestMeta) (contracts.AuthResponse, string, time.Time, error) {
	plain, digest, err := s.security.NewOpaqueToken()
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	activeWorkspaceID, err := s.resolveInitialActiveWorkspace(ctx, user.ID)
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	refreshExpiresAt := time.Now().UTC().Add(s.cfg.RefreshTokenTTL)
	token := RefreshToken{
		ID:                NewID(),
		UserID:            user.ID,
		ActiveWorkspaceID: activeWorkspaceID,
		TokenHash:         digest,
		UserAgent:         meta.UserAgent,
		IPAddress:         meta.IPAddress,
		ExpiresAt:         refreshExpiresAt,
		CreatedAt:         time.Now().UTC(),
	}
	if err := s.store.CreateRefreshToken(ctx, token); err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	response, err := s.AuthResponse(ctx, user, activeWorkspaceID)
	if err != nil {
		return contracts.AuthResponse{}, "", time.Time{}, err
	}
	return response, plain, refreshExpiresAt, nil
}

// resolveInitialActiveWorkspace binds the session at login/register: 0 active
// memberships → unscoped; exactly 1 → that workspace; more than 1 → unscoped so the
// frontend forces an explicit choice. The DB never picks on the user's behalf.
func (s *AuthService) resolveInitialActiveWorkspace(ctx context.Context, userID string) (*string, error) {
	rows, err := s.store.ListUserMemberships(ctx, userID)
	if err != nil {
		return nil, err
	}
	var active []string
	for _, row := range rows {
		if row.Status == "active" {
			active = append(active, row.WorkspaceID)
		}
	}
	if len(active) == 1 {
		id := active[0]
		return &id, nil
	}
	return nil, nil
}

func (s *AuthService) AuthResponse(ctx context.Context, user User, activeWorkspaceID *string) (contracts.AuthResponse, error) {
	expiresAt := time.Now().UTC().Add(s.cfg.AccessTokenTTL)
	resp, err := s.buildUserResponse(ctx, user, activeWorkspaceID)
	if err != nil {
		return contracts.AuthResponse{}, err
	}
	claims := TokenClaims{
		Subject: user.ID,
		Email:   user.Email,
		Name:    user.DisplayName,
		Roles:   resp.Roles,
		Issued:  time.Now().UTC().Unix(),
		Expiry:  expiresAt.Unix(),
	}
	if resp.ActiveWorkspace != nil {
		claims.TenantID = resp.ActiveWorkspace.TenantID
		claims.WorkspaceID = resp.ActiveWorkspace.WorkspaceID
		claims.WorkspaceRole = resp.ActiveWorkspace.Role
	}
	token, err := s.security.SignAccessToken(s.cfg.AccessTokenSecret, claims)
	if err != nil {
		return contracts.AuthResponse{}, err
	}
	return contracts.AuthResponse{AccessToken: token, ExpiresAt: expiresAt, User: resp}, nil
}

// buildUserResponse assembles the two-dimensional identity: platform roles,
// every membership, and the single activeWorkspace the session is bound to (only when
// that membership is still active).
func (s *AuthService) buildUserResponse(ctx context.Context, user User, activeWorkspaceID *string) (contracts.UserResponse, error) {
	roles, err := s.userRoleNames(ctx, user.ID)
	if err != nil {
		return contracts.UserResponse{}, err
	}
	resp := contracts.UserResponse{
		ID:             user.ID,
		Account:        user.Account,
		Email:          user.Email,
		DisplayName:    user.DisplayName,
		AvatarURL:      user.AvatarURL,
		Locale:         user.Locale,
		Timezone:       user.Timezone,
		Theme:          user.Theme,
		MarketingOptIn: user.MarketingOptIn,
		EmailVerified:  user.EmailVerifiedAt != nil,
		Roles:          roles,
	}
	rows, err := s.store.ListUserMemberships(ctx, user.ID)
	if err != nil {
		return contracts.UserResponse{}, err
	}
	resp.Memberships = membershipsFromRows(rows)
	if activeWorkspaceID != nil {
		for _, m := range resp.Memberships {
			if m.WorkspaceID == *activeWorkspaceID && m.Status == "active" {
				active := m
				resp.ActiveWorkspace = &active
				break
			}
		}
	}
	return resp, nil
}

// userRoleNames returns the user's platform role names for the access-token
// `roles` claim; downstream services derive authorization from it (no service
// re-queries iam).
func (s *AuthService) userRoleNames(ctx context.Context, userID string) ([]string, error) {
	roles, err := s.store.UserRoles(ctx, userID)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(roles))
	for _, role := range roles {
		names = append(names, role.Name)
	}
	return names, nil
}

func membershipsFromRows(rows []MembershipRow) []contracts.Membership {
	out := make([]contracts.Membership, 0, len(rows))
	for _, row := range rows {
		out = append(out, contracts.Membership{
			TenantID:      row.TenantID,
			WorkspaceID:   row.WorkspaceID,
			WorkspaceName: row.WorkspaceName,
			Role:          row.Role,
			Status:        row.Status,
		})
	}
	return out
}

type RequestMeta struct {
	UserAgent string
	IPAddress string
}

func RequestMetaFromHTTP(r *http.Request) RequestMeta {
	return RequestMeta{UserAgent: UserAgent(r), IPAddress: ClientIP(r)}
}

func NewID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b[:]))
}
