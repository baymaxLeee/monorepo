package cleanup

import (
	"context"
	"errors"

	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	domaintask "github.com/example/monorepo/canvas/internal/domain/task"
)

type StoryboardCanceller interface {
	CancelDeletedCanvasTask(context.Context, applicationcanvas.Scope, string, string, string) error
}
type ArchiveCanceller interface {
	Cancel(context.Context, applicationcanvasarchive.GetInput) error
}

func CancelTask(storyboards StoryboardCanceller, archives ArchiveCanceller) func(context.Context, applicationcanvas.CanvasTaskCleanupPayload) error {
	return func(ctx context.Context, input applicationcanvas.CanvasTaskCleanupPayload) error {
		switch input.RunType {
		case domaintask.RunTypeCanvasStoryboardGeneration:
			return storyboards.CancelDeletedCanvasTask(ctx, input.Scope, input.ProjectID, input.CanvasID, input.TaskRunID)
		case domaintask.RunTypeCanvasVideoArchiveExport:
			return archives.Cancel(ctx, applicationcanvasarchive.GetInput{
				Scope: applicationcanvasarchive.Scope{
					TenantID: input.Scope.TenantID, WorkspaceID: input.Scope.WorkspaceID, CallerID: input.Scope.CallerID,
				},
				ProjectID: input.ProjectID, CanvasID: input.CanvasID, TaskRunID: input.TaskRunID,
			})
		default:
			return errors.New("unsupported deleted canvas task type")
		}
	}
}
