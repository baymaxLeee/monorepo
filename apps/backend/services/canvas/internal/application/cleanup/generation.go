package cleanup

import (
	"context"
	"errors"
	"time"

	domainimagegeneration "github.com/example/monorepo/canvas/internal/domain/imagegeneration"

	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	applicationdeletion "github.com/example/monorepo/canvas/internal/application/deletion"
	applicationimagegeneration "github.com/example/monorepo/canvas/internal/application/imagegeneration"
	applicationresource "github.com/example/monorepo/canvas/internal/application/resource"
)

const ImageTaskCleanupJobKind = "image.task.cleanup.v1"

type OutputReleaser interface {
	ReleaseOutputsByTargets(context.Context, applicationimagegeneration.Scope, domainimagegeneration.TargetType, []string, time.Time) error
}
type RunReader interface {
	ListRunIDsByTargets(context.Context, applicationimagegeneration.Scope, domainimagegeneration.TargetType, []string) ([]string, error)
}
type GenerationDeletion struct {
	engine OutputReleaser
	runs   RunReader
	queue  *applicationdeletion.Queue
}

func NewGenerationDeletion(engine OutputReleaser, runs RunReader, queue *applicationdeletion.Queue) GenerationDeletion {
	return GenerationDeletion{engine: engine, runs: runs, queue: queue}
}
func (d GenerationDeletion) DeleteGeneration(ctx context.Context, scope applicationresource.Scope, draftID string, now time.Time) error {
	return d.DeleteTargets(ctx, applicationimagegeneration.Scope{
		TenantID: scope.TenantID, WorkspaceID: scope.WorkspaceID, CallerID: scope.CallerID,
	}, domainimagegeneration.TargetResourceAsset, []string{draftID}, now)
}

func (d GenerationDeletion) DeleteTargets(ctx context.Context, scope applicationimagegeneration.Scope, targetType domainimagegeneration.TargetType, targetIDs []string, now time.Time) error {
	for _, targetID := range targetIDs {
		ids, err := d.runs.ListRunIDsByTargets(ctx, scope, targetType, []string{targetID})
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err = d.queue.Enqueue(ctx, scope.TenantID, ImageTaskCleanupJobKind, id, applicationimagegeneration.CancelInput{
				Scope: scope, TargetType: targetType, TargetID: targetID, TaskRunID: id,
			}); err != nil {
				return err
			}
		}
	}
	return d.engine.ReleaseOutputsByTargets(ctx, scope, targetType, targetIDs, now)
}

type canvasNodeVisibility interface {
	HideByCanvasNodes(context.Context, applicationcanvas.Scope, []string, time.Time) error
}

type Visibility struct {
	history, video canvasNodeVisibility
	images         GenerationDeletion
}

func NewVisibility(history, video canvasNodeVisibility, images GenerationDeletion) Visibility {
	return Visibility{history, video, images}
}
func (v Visibility) HideByCanvasNodes(ctx context.Context, scope applicationcanvas.Scope, ids []string, hiddenAt time.Time) error {
	return errors.Join(v.history.HideByCanvasNodes(ctx, scope, ids, hiddenAt), v.video.HideByCanvasNodes(ctx, scope, ids, hiddenAt), v.images.DeleteTargets(ctx, applicationimagegeneration.Scope{
		TenantID: scope.TenantID, WorkspaceID: scope.WorkspaceID, CallerID: scope.CallerID,
	}, domainimagegeneration.TargetCanvasNode, ids, hiddenAt))
}
