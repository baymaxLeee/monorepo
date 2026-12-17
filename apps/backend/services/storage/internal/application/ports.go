package application

import (
	"context"
	"io"
	"time"

	"github.com/example/monorepo/storage/internal/domain"
)

type StagedBlob struct {
	UploadID, TemporaryKey, SHA256, DetectedMediaType string
	SizeBytes                                         int64
}

type BlobReader struct {
	Body io.ReadSeekCloser
	Size int64
}

type BlobStore interface {
	Stage(context.Context, string, io.Reader, int64) (StagedBlob, error)
	Commit(context.Context, StagedBlob, string) error
	Abort(context.Context, StagedBlob) error
	Open(context.Context, string) (BlobReader, error)
	Delete(context.Context, string) error
}
type CleanupStorage interface {
	CleanupUpload(context.Context, string) error
	Delete(context.Context, string) error
}

type AssetRepository interface {
	BeginUpload(context.Context, CreateUploadInput, string, time.Time, time.Time) (BeginUploadResult, error)
	BeginRevisionAppend(context.Context, AppendRevisionInput, string, time.Time, time.Time) (BeginUploadResult, error)
	CreateUploadSession(context.Context, CreateUploadSessionInput, string, time.Time, time.Time) (UploadSession, error)
	ClaimUploadSession(context.Context, string, time.Time) (UploadSession, error)
	GetUploadSession(context.Context, string, string) (UploadSession, error)
	FailUpload(context.Context, string, string, time.Time) error
	CompleteUpload(context.Context, CompleteUploadInput) (CompleteUploadResult, error)
	CompleteRevisionAppend(context.Context, CompleteRevisionAppendInput) (CompleteUploadResult, error)
	GetRevision(context.Context, string, string) (domain.Asset, domain.Revision, string, error)
	PrepareClaim(context.Context, PrepareClaimInput, string, time.Time) (domain.Claim, error)
	ActivateClaim(context.Context, ClaimMutationInput, time.Time) (domain.Claim, error)
	ReleaseClaim(context.Context, ClaimMutationInput, time.Time) (domain.Claim, error)
	ClaimAuthorizesRevision(context.Context, ClaimAuthorizationInput) (bool, error)
}
type CollectionRepository interface {
	ExpireLeases(context.Context, time.Time, int) (int, error)
	ReconcileBlockingClaimCounts(context.Context, time.Time, int) (int, error)
	ClaimExpiredUploads(context.Context, time.Time, time.Time, int) ([]ExpiredUpload, error)
	CompleteUploadCleanup(context.Context, ExpiredUpload) error
	MarkCandidates(context.Context, time.Time, time.Time, time.Time, int) (int, error)
	ClaimDeletions(context.Context, time.Time, time.Time, int) ([]DeletionCandidate, error)
	CompleteDeletion(context.Context, DeletionCandidate, time.Time) error
	RetryDeletion(context.Context, DeletionCandidate, time.Time, string) error
}

type CreateUploadInput struct {
	Filename, MediaType           string
	CallerService, IdempotencyKey string
}

type AppendRevisionInput struct {
	Filename, MediaType                                    string
	CallerService, IdempotencyKey, AssetID, BaseRevisionID string
	OwnerType, OwnerID, Slot                               string
	Generation                                             int64
}

type BeginUploadResult struct {
	UploadID, AssetID, RevisionID string
	Completed                     bool
}

type CreateUploadSessionInput struct {
	Filename, MediaType           string
	CallerService, IdempotencyKey string
	SizeBytes                     int64
}

type UploadSession struct {
	ID, Filename, MediaType                                   string
	CallerService, IdempotencyKey, State, AssetID, RevisionID string
	SizeBytes                                                 int64
	ExpiresAt                                                 time.Time
	TargetAssetID, BaseRevisionID, OwnerType, OwnerID, Slot   string
	Generation                                                int64
}

type CompleteUploadInput struct {
	UploadID, AssetID, RevisionID, BlobID, StorageKey, SHA256 string
	UploadClaimID, UploadLeaseOwnerService                    string
	Filename, MediaType                                       string
	SizeBytes                                                 int64
	Now                                                       time.Time
	UploadLeaseExpiresAt                                      time.Time
}

type CompleteRevisionAppendInput struct {
	CompleteUploadInput
	BaseRevisionID, OwnerService, OwnerType, OwnerID, Slot string
	Generation                                             int64
}

type CompleteUploadResult struct {
	Asset            domain.Asset
	Revision         domain.Revision
	UnusedStorageKey string
}

type PrepareClaimInput struct {
	OwnerService, OwnerType, OwnerID, Slot string
	AssetID, RevisionID                    string
	Kind                                   domain.ClaimKind
	Generation                             int64
	ExpiresAt                              *time.Time
}

type ClaimMutationInput struct {
	OwnerService, OwnerType, OwnerID, Slot string
	Generation                             int64
}

type ClaimAuthorizationInput struct {
	OwnerService        string
	AssetID, RevisionID string
	ValidUntil          time.Time
}

type DeletionCandidate struct {
	AssetID      string
	StateVersion int64
	Blobs        []DeletionBlob
}

type ExpiredUpload struct {
	ID string
}

type DeletionBlob struct {
	ID, StorageKey string
}
