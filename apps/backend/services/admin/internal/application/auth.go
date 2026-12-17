package application

type Actor struct {
	UserID, Name, Email, WorkspaceID, TenantID, WorkspaceRole string
	Roles                                                     map[string]bool
}

func (a Actor) CanWriteWorkspace() bool {
	return a.WorkspaceID != "" && a.WorkspaceRole == "workspace_admin"
}
func (a Actor) IsSuperAdmin() bool { return a.Roles["super_admin"] }
func RequireWorkspaceAdmin(a Actor) error {
	if !a.CanWriteWorkspace() {
		return Forbidden("workspace_admin role required")
	}
	return nil
}
