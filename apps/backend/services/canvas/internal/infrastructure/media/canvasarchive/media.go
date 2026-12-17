package canvasarchive

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	"github.com/example/monorepo/canvas/internal/infrastructure/storageclient"
)

type Media struct {
	assets   *storageclient.Client
	clock    applicationcanvasarchive.Clock
	tempRoot string
}

func NewMedia(assets *storageclient.Client, clock applicationcanvasarchive.Clock, tempRoot string) *Media {
	return &Media{assets: assets, clock: clock, tempRoot: tempRoot}
}

func (media *Media) Build(ctx context.Context, execution applicationcanvasarchive.Execution) (applicationcanvasarchive.SuccessResult, error) {
	directory, err := os.MkdirTemp(media.tempRoot, "canvas-archive-")
	if err != nil {
		return applicationcanvasarchive.SuccessResult{}, err
	}
	defer os.RemoveAll(directory) //nolint:errcheck
	inputs := make([]Input, 0, len(execution.Inputs))
	for index := range execution.Inputs {
		input := execution.Inputs[index]
		inputs = append(inputs, Input{EntryName: input.EntryName, SourceAssetID: input.SourceAssetID, ExpectedSize: input.MediaSize, Open: func(openCtx context.Context) (io.ReadCloser, error) {
			return media.assets.Open(openCtx, storageclient.RevisionRef{AssetID: input.SourceAssetID, RevisionID: input.SourceRevisionID})
		}})
	}
	archive, err := NewBuilder(NewFFprobeProber(nil)).Build(ctx, filepath.Join(directory, "archive.zip"), execution.Export.CreatedAt, strings.TrimSuffix(execution.Export.OutputFilename, ".zip")+".fcpxml", inputs)
	if err != nil {
		return applicationcanvasarchive.SuccessResult{}, err
	}
	file, err := os.Open(archive.Path)
	if err != nil {
		return applicationcanvasarchive.SuccessResult{}, err
	}
	defer file.Close() //nolint:errcheck
	revision, err := media.assets.Upload(ctx, storageclient.UploadInput{Filename: execution.Export.OutputFilename, MediaType: "application/zip", IdempotencyKey: "canvas-archive:" + execution.Export.TaskRunID, Body: file})
	if err != nil {
		return applicationcanvasarchive.SuccessResult{}, err
	}
	if revision.SizeBytes != archive.Size || !strings.EqualFold(revision.SHA256, archive.SHA256) {
		return applicationcanvasarchive.SuccessResult{}, errors.New("asset archive upload checksum mismatch")
	}
	retentionStartedAt := media.clock.Now()
	return applicationcanvasarchive.SuccessResult{AssetID: revision.AssetID, RevisionID: revision.RevisionID, SHA256: archive.SHA256, Size: archive.Size, RetentionStartedAt: retentionStartedAt}, nil
}

func (media *Media) Open(ctx context.Context, item applicationcanvasarchive.Export) (io.ReadCloser, error) {
	return media.assets.Open(ctx, storageclient.RevisionRef{AssetID: item.OutputAssetID, RevisionID: item.OutputRevisionID})
}
