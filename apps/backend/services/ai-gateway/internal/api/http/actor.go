package httpapi

import (
	"net/http"
	"strings"

	"github.com/example/monorepo/ai-gateway/internal/application"
)

func actor(r *http.Request) (application.Actor, error) {
	userID := r.Header.Get("X-Auth-User-ID")
	if userID == "" {
		return application.Actor{}, application.NewError(401, "unauthorized", "X-Auth-User-ID header is required")
	}
	roles := map[string]bool{}
	for _, role := range strings.Split(r.Header.Get("X-Auth-Roles"), ",") {
		if role = strings.TrimSpace(role); role != "" {
			roles[role] = true
		}
	}
	name := r.Header.Get("X-Auth-Name")
	if name == "" {
		name = userID
	}
	return application.Actor{UserID: userID, Name: name, Email: r.Header.Get("X-Auth-Email"), WorkspaceID: r.Header.Get("X-Auth-Workspace-ID"), TenantID: r.Header.Get("X-Auth-Tenant-ID"), WorkspaceRole: r.Header.Get("X-Auth-Workspace-Role"), Roles: roles}, nil
}
