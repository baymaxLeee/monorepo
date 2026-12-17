package application

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/example/monorepo/iam/internal/application/contracts"
	"github.com/example/monorepo/iam/internal/domain"
)

type RoleService struct {
	store RoleStore
}

func NewRoleService(store RoleStore) *RoleService {
	return &RoleService{store: store}
}

// IsSuperAdmin reports whether the user holds the platform super_admin role.
// Queried against the DB so a freshly revoked role takes effect immediately.
func (s *RoleService) IsSuperAdmin(ctx context.Context, userID string) (bool, error) {
	roles, err := s.store.UserRoles(ctx, userID)
	if err != nil {
		return false, err
	}
	for _, role := range roles {
		if role.Name == domain.RoleSuperAdmin {
			return true, nil
		}
	}
	return false, nil
}

func (s *RoleService) List(ctx context.Context) ([]contracts.RoleResponse, error) {
	roles, err := s.store.ListRoles(ctx)
	if err != nil {
		return nil, err
	}
	return RoleResponses(roles), nil
}

func (s *RoleService) ListUserRoles(ctx context.Context, userID string) ([]contracts.RoleResponse, error) {
	roles, err := s.store.UserRoles(ctx, userID)
	if err != nil {
		return nil, err
	}
	return RoleResponses(roles), nil
}

func (s *RoleService) Assign(ctx context.Context, userID, roleID string, meta AuditMeta) error {
	roleID = strings.TrimSpace(roleID)
	if roleID == "" {
		return ErrInvalidRole
	}
	roleName := ""
	if role, e := s.store.RoleByID(ctx, roleID); e == nil {
		roleName = role.Name
	}
	err := mutateWithAudit(ctx, s.store, s.store.WithinRole, auditEntry{
		Action: "platform.role.assign",
		Actor:  meta.ActorUserID,
		Target: userID,
		After:  map[string]any{"roleId": roleID, "role": roleName},
		Trace:  meta.TraceID,
	}, func(txStore RoleTx) error {
		if err := txStore.AssignRole(ctx, userID, roleID); err != nil {
			return err
		}
		return txStore.RevokeUserLogins(ctx, userID)
	})
	if err != nil {
		return ErrRoleAssignmentFailed
	}
	return nil
}

// Remove revokes a platform role. Revoking the last super_admin is rejected so
// the platform never ends up without an administrator.
func (s *RoleService) Remove(ctx context.Context, userID, roleID string, meta AuditMeta) error {
	role, err := s.store.RoleByID(ctx, roleID)
	if err != nil {
		return ErrRoleAssignmentAbsent
	}
	removeErr := mutateWithAudit(ctx, s.store, s.store.WithinRole, auditEntry{
		Action: "platform.role.remove",
		Actor:  meta.ActorUserID,
		Target: userID,
		Before: map[string]any{"roleId": roleID, "role": role.Name},
		Trace:  meta.TraceID,
	}, func(txStore RoleTx) error {
		return txStore.RemoveRolePreservingSuperAdmin(ctx, userID, roleID)
	})
	if errors.Is(removeErr, ErrStoreInvariant) {
		return ErrLastSuperAdmin
	}
	if removeErr != nil {
		return ErrRoleAssignmentAbsent
	}
	return nil
}

func RoleResponse(role Role) contracts.RoleResponse {
	return contracts.RoleResponse{
		ID:          role.ID,
		Name:        role.Name,
		Description: role.Description,
		CreatedAt:   role.CreatedAt.UTC().Format(time.RFC3339),
	}
}

func RoleResponses(roles []Role) []contracts.RoleResponse {
	out := make([]contracts.RoleResponse, 0, len(roles))
	for _, role := range roles {
		out = append(out, RoleResponse(role))
	}
	return out
}
