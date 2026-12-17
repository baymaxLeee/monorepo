package history

import (
	"time"

	domaincanvasnode "github.com/example/monorepo/canvas/internal/domain/canvas"
	domaingenerationinput "github.com/example/monorepo/canvas/internal/domain/generationinput"
	domainvideo "github.com/example/monorepo/canvas/internal/domain/videogeneration"
)

// Entry is the read model for image, text and video generation history.
type Entry struct {
	TaskRunID, TenantID, ProjectID, CanvasID, NodeID string
	CallerID                                         string
	WorkspaceID                                      *string
	Status, OutputURL, ErrorCode, ErrorMessage       string
	FirstFrameAssetID, LastFrameAssetID              string
	FirstFrameURL, LastFrameURL                      string
	Inputs                                           []domaingenerationinput.Input
	ProviderStatus                                   domainvideo.ProviderStatus
	ProviderTaskID                                   string
	SeedanceTaskID                                   string
	NodeType                                         domaincanvasnode.NodeType
	OutputAssetID                                    string
	OutputText                                       string
	ModelServiceID, Prompt                           string
	Resolution                                       domainvideo.Resolution
	AspectRatio                                      domainvideo.AspectRatio
	DurationSeconds                                  int32
	GenerateAudio, Watermark                         bool
	StateVersion                                     int64
	CreatedAt, UpdatedAt                             time.Time
	FinishedAt                                       *time.Time
}
