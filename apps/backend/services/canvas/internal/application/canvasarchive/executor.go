package canvasarchive

import (
	"context"

	"github.com/example/monorepo/canvas/internal/application/task"
	domain "github.com/example/monorepo/canvas/internal/domain/task"
)

type Media interface {
	Build(context.Context, Execution) (SuccessResult, error)
}

type Executor struct {
	*Service
	media Media
}

func NewExecutor(service *Service, media Media) *Executor { return &Executor{service, media} }
func (*Executor) RunType() domain.RunType                 { return domain.RunTypeCanvasVideoArchiveExport }
func (e *Executor) Execute(ctx context.Context, attempt task.Attempt) error {
	execution, err := e.LoadExecution(ctx, attempt.TaskRunID())
	if err != nil {
		return err
	}
	item := execution.Export
	result := SuccessResult{AssetID: item.OutputAssetID, RevisionID: item.OutputRevisionID, SHA256: item.OutputSHA256, Size: item.OutputSize}
	if item.RetentionStartedAt != nil {
		result.RetentionStartedAt = *item.RetentionStartedAt
	}
	if result.AssetID == "" || result.RevisionID == "" {
		result, err = e.media.Build(ctx, execution)
		if err != nil {
			return err
		}
		if err = e.RecordOutput(ctx, attempt, result); err != nil {
			return err
		}
	}
	return e.CommitSuccess(ctx, attempt, result)
}
