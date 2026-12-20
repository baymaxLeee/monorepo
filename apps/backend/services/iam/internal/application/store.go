package application

import (
	"context"
	"errors"
	"time"
)

var (
	ErrStoreNotFound        = errors.New("not found")
	ErrStoreRefreshReplay   = errors.New("refresh token already rotated")
	ErrStoreConflict        = errors.New("conflict")
	ErrStoreNotActiveMember = errors.New("not an active member")
	ErrStoreInvariant       = errors.New("operation violates an invariant")
)

type AuditWriter interface {
	RecordAudit(context.Context, IamAuditEvent) error
}

type SessionReader interface {
	ListUserMemberships(context.Context, string) ([]MembershipRow, error)
	UserRoles(context.Context, string) ([]Role, error)
}

type AuthStore interface {
	AuditWriter
	SessionReader
	WithinAuth(context.Context, func(AuthTx) error) error
	CreateRegisteredUser(context.Context, User, string, string, string) error
	UserByAccount(context.Context, string) (User, string, error)
	UserExistsByAccount(context.Context, string) (bool, error)
	UserByID(context.Context, string) (User, error)
	CreateNativeGrant(context.Context, string, NativeGrant) error
	RevokeLogin(context.Context, string) error
	MarkLogin(context.Context, string) error
	WorkspaceByID(context.Context, string) (Workspace, error)
}

type AuthTx interface {
	AuditWriter
	SessionReader
	CreateLogin(context.Context, LoginSession, RefreshToken) error
	ExchangeNativeGrant(context.Context, string, RefreshToken) (LoginSession, error)
	RotateRefreshToken(context.Context, string, RefreshToken, *WorkspaceSwitch) (LoginSession, error)
}

type RoleStore interface {
	AuditWriter
	WithinRole(context.Context, func(RoleTx) error) error
	RoleByID(context.Context, string) (Role, error)
	UserRoles(context.Context, string) ([]Role, error)
	ListRoles(context.Context) ([]Role, error)
}

type RoleTx interface {
	AuditWriter
	AssignRole(context.Context, string, string) error
	RemoveRolePreservingSuperAdmin(context.Context, string, string) error
	RevokeUserLogins(context.Context, string) error
}

type WorkspaceStore interface {
	ActiveMembership(context.Context, string, string) (MembershipRow, error)
	AuditWriter
	WithinWorkspace(context.Context, func(WorkspaceTx) error) error
	ListWorkspaces(context.Context) ([]Workspace, error)
	ListWorkspacesForAdmin(context.Context) ([]WorkspaceAdminRow, error)
	TenantByID(context.Context, string) (Tenant, error)
	UserByID(context.Context, string) (User, error)
	WorkspaceByID(context.Context, string) (Workspace, error)
	ListWorkspaceMembers(context.Context, string, string) ([]WorkspaceMemberRow, error)
	MemberRoleStatus(context.Context, string, string) (string, string, error)
	ListTenants(context.Context) ([]Tenant, error)
}

type WorkspaceTx interface {
	AuditWriter
	CreateTenant(context.Context, Tenant) error
	CreateWorkspaceWithOwner(context.Context, Workspace, string) error
	CreateWorkspaceWithNewOwner(context.Context, Workspace, User, string, string) error
	CreateUserWithMembership(context.Context, User, string, string, string, string, string) error
	TransferOwner(context.Context, string, string) error
	RevokeUserLogins(context.Context, string) error
	ApproveMembership(context.Context, string, string, string) error
	RejectMembership(context.Context, string, string, string, string) error
	SetMemberRole(context.Context, string, string, string) error
	ApplyMembership(context.Context, string, string) error
}

type SeedStore interface {
	AuditWriter
	WithinSeed(context.Context, func(SeedTx) error) error
}

type SeedTx interface {
	AuditWriter
	EnsureTenant(context.Context, Tenant) error
	EnsureUserWithPassword(context.Context, User, string, string) error
	EnsureRole(context.Context, Role) error
	RoleByName(context.Context, string) (Role, error)
	AssignRole(context.Context, string, string) error
	EnsureWorkspace(context.Context, Workspace) error
	EnsureWorkspaceMember(context.Context, string, string, string, string) error
	EnsureAllUsersInGuestWorkspace(context.Context, string) error
}

type User struct {
	ID, Account, Email, EmailNormalized, DisplayName string
	AvatarURL, Phone, Locale, Timezone, Theme        string
	MarketingOptIn                                   bool
	EmailVerifiedAt, DisabledAt, LastLoginAt         *time.Time
	CreatedAt, UpdatedAt                             time.Time
}

type LoginSession struct {
	ID                string
	User              User
	ActiveWorkspaceID *string
}

type NativeGrant struct {
	LoginID, UserID, WorkspaceID, CodeHash string
	ExpiresAt                              time.Time
}

type WorkspaceSwitch struct {
	LoginID, UserID, WorkspaceID string
}

type RefreshToken struct {
	ID, TokenHash, UserAgent, IPAddress string
	ExpiresAt, CreatedAt                time.Time
}

type Role struct {
	ID, Name, Description string
	CreatedAt, UpdatedAt  time.Time
}

type Tenant struct {
	ID, Name, Slug       string
	CreatedAt, UpdatedAt time.Time
}

type Workspace struct {
	TenantID, ID, Name, Slug, OwnerUserID, JoinPolicy string
	SystemManaged                                     bool
	SystemKey                                         *string
	CreatedAt, UpdatedAt                              time.Time
}

type IamAuditEvent struct {
	ID, Action, Result                                                             string
	ActorUserID, TargetUserID, WorkspaceID, BeforeJSON, AfterJSON, Reason, TraceID *string
	CreatedAt                                                                      time.Time
}

type WorkspaceAdminRow struct {
	TenantID, ID, Name, Slug, OwnerUserID, JoinPolicy string
	SystemManaged                                     bool
	MemberCount                                       int64
	CreatedAt                                         time.Time
}

type MembershipRow struct {
	TenantID, WorkspaceID, WorkspaceName, Role, Status string
}

type WorkspaceMemberRow struct {
	UserID, Account, DisplayName, Email, Role, Status string
	ReviewedBy, RejectionReason                       *string
	ReviewedAt                                        *time.Time
	CreatedAt                                         time.Time
}
