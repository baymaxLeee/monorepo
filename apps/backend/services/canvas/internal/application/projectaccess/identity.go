package projectaccess

import (
	"context"
	"errors"

	"github.com/example/monorepo/canvas/internal/application/requestcontext"
)

type GatewayPermissions struct{}

func (GatewayPermissions) Permissions(
	ctx context.Context, tenantID string, workspaceID *string, userID string,
) (Permissions, error) {
	metadata, ok := requestcontext.MetadataFromContext(ctx)
	if !ok || metadata.TenantID != tenantID || metadata.UserID != userID || workspaceID == nil || metadata.WorkspaceID != *workspaceID {
		return Permissions{}, errors.New("trusted request identity does not match project scope")
	}
	if metadata.WorkspaceRole == "workspace_admin" {
		return Permissions{Read: true, Update: true}, nil
	}
	return Permissions{}, nil
}
