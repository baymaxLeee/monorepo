package bootstrap

import (
	"context"
	"time"

	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	applicationquota "github.com/example/monorepo/canvas/internal/application/quota"
	"github.com/google/uuid"
)

type uuidGenerator struct{}

func (uuidGenerator) NewID() (string, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	return id.String(), nil
}

type utcClock struct{}

func (utcClock) Now() time.Time { return time.Now().UTC() }

type processRole string

const (
	roleServer processRole = "server"
	roleWorker processRole = "worker"
)

type unavailableQuotaLimits struct{}

func (unavailableQuotaLimits) Limit(context.Context, string, applicationquota.ResourceType) (applicationquota.Limit, error) {
	return applicationquota.Limit{}, applicationquota.ErrUnavailable
}

type archiveCanvasAccess struct {
	canvases interface {
		Validate(context.Context, applicationcanvas.Scope, string, string) error
	}
}

func (access archiveCanvasAccess) Validate(
	ctx context.Context,
	scope applicationcanvasarchive.Scope,
	projectID string,
	canvasID string,
) error {
	return access.canvases.Validate(ctx, applicationcanvas.Scope{
		TenantID: scope.TenantID, WorkspaceID: scope.WorkspaceID, CallerID: scope.CallerID,
	}, projectID, canvasID)
}
