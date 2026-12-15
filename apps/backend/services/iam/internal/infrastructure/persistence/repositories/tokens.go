package repositories

import (
	"context"
	"errors"

	"github.com/example/monorepo/iam/internal/application"
	"github.com/example/monorepo/iam/internal/infrastructure/persistence/sqlc"
)

func (s *Store) requireActiveMember(ctx context.Context, userID, workspaceID string) error {
	member, err := s.q.LockMember(ctx, sqlc.LockMemberParams{WorkspaceID: workspaceID, UserID: userID})
	if err != nil {
		return missing(err)
	}
	if member.Status != "active" {
		return ErrNotFound
	}
	return nil
}

func (s *Store) LoginActive(ctx context.Context, loginID, userID string) (bool, error) {
	return s.q.LoginActive(ctx, sqlc.LoginActiveParams{ID: loginID, UserID: userID})
}

func (s *Store) CreateLogin(ctx context.Context, session application.LoginSession, token application.RefreshToken) error {
	return s.inTx(ctx, func(tx *Store) error {
		if err := tx.q.CreateLogin(ctx, sqlc.CreateLoginParams{ID: session.ID, UserID: session.User.ID, CreatedAt: token.CreatedAt}); err != nil {
			return err
		}
		return tx.saveToken(ctx, session, "web", token)
	})
}

func (s *Store) saveToken(ctx context.Context, session application.LoginSession, client string, v application.RefreshToken) error {
	return s.q.CreateRefreshToken(ctx, sqlc.CreateRefreshTokenParams{
		ID: v.ID, LoginID: session.ID, Client: client, ActiveWorkspaceID: session.ActiveWorkspaceID,
		TokenHash: v.TokenHash, UserAgent: v.UserAgent, IPAddress: v.IPAddress, ExpiresAt: v.ExpiresAt, CreatedAt: v.CreatedAt,
	})
}

func (s *Store) CreateNativeGrant(ctx context.Context, hash string, grant application.NativeGrant) error {
	return s.inTx(ctx, func(tx *Store) error {
		web, err := tx.q.LockToken(ctx, hash)
		if err != nil {
			return missing(err)
		}
		if web.ReplacedByTokenID != nil || web.Client != "web" || web.LoginID != grant.LoginID || web.UserID != grant.UserID ||
			web.ActiveWorkspaceID == nil || *web.ActiveWorkspaceID != grant.WorkspaceID {
			return application.ErrInvalidRefreshToken
		}
		if err := tx.requireActiveMember(ctx, grant.UserID, grant.WorkspaceID); err != nil {
			return err
		}
		if err := tx.q.DeleteExpiredGrants(ctx); err != nil {
			return err
		}
		return tx.q.CreateNativeGrant(ctx, sqlc.CreateNativeGrantParams{
			CodeHash: grant.CodeHash, LoginID: grant.LoginID, WorkspaceID: grant.WorkspaceID, ExpiresAt: grant.ExpiresAt,
		})
	})
}

func (s *Store) ExchangeNativeGrant(ctx context.Context, hash string, next application.RefreshToken) (application.LoginSession, error) {
	var session application.LoginSession
	err := s.inTx(ctx, func(tx *Store) error {
		grant, err := tx.q.LockNativeGrant(ctx, hash)
		if err != nil {
			return missing(err)
		}
		if err := tx.requireActiveMember(ctx, grant.UserID, grant.WorkspaceID); err != nil {
			return err
		}
		if err := tx.q.ConsumeNativeGrant(ctx, hash); err != nil {
			return err
		}
		user, err := tx.UserByID(ctx, grant.UserID)
		if err != nil {
			return err
		}
		session = application.LoginSession{ID: grant.LoginID, User: user, ActiveWorkspaceID: &grant.WorkspaceID}
		return tx.saveToken(ctx, session, "native", next)
	})
	return session, err
}

func (s *Store) RevokeLogin(ctx context.Context, tokenHash string) error {
	return s.q.RevokeLogin(ctx, tokenHash)
}

func (s *Store) RevokeUserLogins(ctx context.Context, userID string) error {
	return s.q.RevokeUserLogins(ctx, userID)
}

func (s *Store) RotateRefreshToken(ctx context.Context, hash string, next application.RefreshToken, target *application.WorkspaceSwitch) (application.LoginSession, error) {
	var session application.LoginSession
	err := s.inTx(ctx, func(tx *Store) error {
		old, err := tx.q.LockToken(ctx, hash)
		if err != nil {
			return missing(err)
		}
		if old.ReplacedByTokenID != nil {
			return application.ErrStoreRefreshReplay
		}
		workspace := old.ActiveWorkspaceID
		if target != nil {
			if old.UserID != target.UserID || old.LoginID != target.LoginID {
				return ErrNotFound
			}
			workspace = &target.WorkspaceID
		}
		if workspace != nil {
			_, status, err := tx.MemberRoleStatus(ctx, *workspace, old.UserID)
			if err != nil && !errors.Is(err, ErrNotFound) {
				return err
			}
			if status != "active" {
				if target != nil {
					return ErrNotActiveMember
				}
				workspace = nil
			}
		}
		user, err := tx.UserByID(ctx, old.UserID)
		if err != nil {
			return err
		}
		session = application.LoginSession{ID: old.LoginID, User: user, ActiveWorkspaceID: workspace}
		if err := tx.saveToken(ctx, session, old.Client, next); err != nil {
			return err
		}
		return tx.q.ReplaceToken(ctx, sqlc.ReplaceTokenParams{ID: old.ID, ReplacedByTokenID: &next.ID})
	})
	return session, err
}
