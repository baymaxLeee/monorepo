package application

type Actor struct {
	UserID, Name, Email, WorkspaceID, TenantID, WorkspaceRole string
	Roles                                                     map[string]bool
}

func (a Actor) IsSuperAdmin() bool { return a.Roles["super_admin"] }
func RequireSuperAdmin(a Actor) error {
	if !a.IsSuperAdmin() {
		return Forbidden("super_admin role required")
	}
	return nil
}
