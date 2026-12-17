package firstlastframe

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	frames "github.com/example/monorepo/canvas/internal/application/firstlastframe"
	"github.com/example/monorepo/canvas/internal/infrastructure/storageclient"
)

type Media struct {
	assets    *storageclient.Client
	extractor *FFmpegExtractor
	tempRoot  string
}

func NewMedia(assets *storageclient.Client, tempRoot string) *Media {
	return &Media{assets, NewFFmpegExtractor(nil), tempRoot}
}

type extracted struct {
	assets *storageclient.Client
	dir    string
}

func (m *Media) Extract(ctx context.Context, execution frames.Execution) (frames.Extracted, error) {
	dir, err := os.MkdirTemp(m.tempRoot, "canvas-first-last-frame-")
	if err != nil {
		return nil, err
	}
	pair := &extracted{m.assets, dir}
	source := filepath.Join(dir, "video")
	if err = m.download(ctx, execution, source); err == nil {
		err = m.extractor.Extract(ctx, source, filepath.Join(dir, "first.jpg"), filepath.Join(dir, "last.jpg"))
	}
	if err != nil {
		return nil, errors.Join(err, pair.Close())
	}
	return pair, nil
}
func (p *extracted) Close() error { return os.RemoveAll(p.dir) }
func (p *extracted) Upload(ctx context.Context, frame frames.Position, key string) (frames.Artifact, error) {
	filename := string(frame) + ".jpg"
	file, err := os.Open(filepath.Join(p.dir, filename))
	if err != nil {
		return frames.Artifact{}, err
	}
	defer file.Close() //nolint:errcheck
	info, err := file.Stat()
	if err != nil {
		return frames.Artifact{}, err
	}
	if info.Size() <= 0 {
		return frames.Artifact{}, errors.New("frame JPEG is empty")
	}
	stored, err := p.assets.Upload(ctx, storageclient.UploadInput{Filename: filename, MediaType: "image/jpeg", IdempotencyKey: key, Body: file})
	if err != nil {
		return frames.Artifact{}, err
	}
	if !stored.Valid() || stored.SizeBytes != info.Size() {
		return frames.Artifact{}, errors.New("invalid uploaded frame")
	}
	return frames.Artifact{AssetID: stored.AssetID, RevisionID: stored.RevisionID, Size: stored.SizeBytes}, nil
}
func (m *Media) download(ctx context.Context, execution frames.Execution, target string) error {
	reader, err := m.assets.Open(ctx, storageclient.RevisionRef{AssetID: execution.SourceSourceAssetID, RevisionID: execution.SourceSourceRevisionID})
	if err != nil {
		return fmt.Errorf("open source video artifact: %w", err)
	}
	defer reader.Close() //nolint:errcheck
	file, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, reader)
	closeErr := file.Close()
	if copyErr != nil {
		return fmt.Errorf("download source video artifact: %w", copyErr)
	}
	if closeErr != nil {
		return fmt.Errorf("close source video file: %w", closeErr)
	}
	return nil
}
