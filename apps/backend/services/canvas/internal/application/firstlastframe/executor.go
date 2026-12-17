package firstlastframe

import (
	"context"
	"errors"
	"fmt"

	"github.com/example/monorepo/canvas/internal/application/task"
	domain "github.com/example/monorepo/canvas/internal/domain/task"
)

type Position string

const (
	First Position = "first"
	Last  Position = "last"
)

type Artifact struct {
	AssetID, RevisionID string
	Size                int64
}
type Extracted interface {
	Upload(context.Context, Position, string) (Artifact, error)
	Close() error
}
type Media interface {
	Extract(context.Context, Execution) (Extracted, error)
}
type Executor struct {
	*Service
	media Media
}

func NewExecutor(service *Service, media Media) *Executor { return &Executor{service, media} }
func (*Executor) RunType() domain.RunType {
	return domain.RunTypeCanvasNodeVideoFirstLastFrameExtraction
}
func (e *Executor) Execute(ctx context.Context, attempt task.Attempt) (err error) {
	input, err := e.LoadExecution(ctx, attempt.TaskRunID())
	if err != nil {
		return err
	}
	first := Artifact{input.FirstFrameCheckpointAssetID, input.FirstFrameCheckpointRevisionID, input.FirstFrameCheckpointSizeBytes}
	last := Artifact{input.LastFrameCheckpointAssetID, input.LastFrameCheckpointRevisionID, input.LastFrameCheckpointSizeBytes}
	for _, a := range []Artifact{first, last} {
		if a != (Artifact{}) && (a.AssetID == "" || a.RevisionID == "" || a.Size <= 0) {
			return errors.New("incomplete frame checkpoint")
		}
	}
	if first.AssetID == "" || last.AssetID == "" {
		pair, err := e.media.Extract(ctx, input)
		if err != nil {
			return fmt.Errorf("extract frames: %w", err)
		}
		defer func() { _ = pair.Close() }()
		if first.AssetID == "" {
			first, err = pair.Upload(ctx, First, "first-last-frame:"+input.TaskRunID+":first")
			if err != nil {
				return fmt.Errorf("upload first frame: %w", err)
			}
			if err = e.RecordCheckpoint(ctx, attempt, Result{FirstFrameSourceAssetID: first.AssetID, FirstFrameSourceRevisionID: first.RevisionID, FirstFrameSizeBytes: first.Size}); err != nil {
				return err
			}
		}
		if last.AssetID == "" {
			last, err = pair.Upload(ctx, Last, "first-last-frame:"+input.TaskRunID+":last")
			if err != nil {
				return fmt.Errorf("upload last frame: %w", err)
			}
			if err = e.RecordCheckpoint(ctx, attempt, Result{LastFrameSourceAssetID: last.AssetID, LastFrameSourceRevisionID: last.RevisionID, LastFrameSizeBytes: last.Size}); err != nil {
				return err
			}
		}
	}
	return e.CommitSuccess(ctx, attempt, Result{
		FirstFrameSourceAssetID: first.AssetID, FirstFrameSourceRevisionID: first.RevisionID, FirstFrameSizeBytes: first.Size,
		LastFrameSourceAssetID: last.AssetID, LastFrameSourceRevisionID: last.RevisionID, LastFrameSizeBytes: last.Size,
	})
}
