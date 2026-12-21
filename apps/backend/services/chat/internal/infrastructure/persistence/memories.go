package persistence

import (
	"context"
	"errors"

	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/chat/internal/infrastructure/persistence/sqlc"
	"github.com/example/monorepo/inner-api-go/sessionhost"
	"github.com/jackc/pgx/v5"
)

func (repository *Repository) RecallMemory(ctx context.Context, s application.AuthContext) (*sessionhost.MemoryContext, error) {
	rows, err := repository.queries.RecallMemory(ctx, sqlc.RecallMemoryParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID})
	if err != nil {
		return nil, err
	}
	out := &sessionhost.MemoryContext{Topics: []string{}}
	for _, row := range rows {
		if row.Slot == "personal" {
			out.Personal = &row.Personal
		} else {
			out.Topics = append(out.Topics, row.Slot)
		}
	}
	return out, nil
}

func (repository *Repository) ListMemoryDocuments(ctx context.Context, s application.AuthContext) ([]application.MemoryDocument, error) {
	rows, err := repository.queries.ListMemoryDocuments(ctx, sqlc.ListMemoryDocumentsParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID})
	if err != nil {
		return nil, err
	}
	docs := make([]application.MemoryDocument, len(rows))
	for i, row := range rows {
		docs[i] = application.MemoryDocument{Slot: row.Slot, Version: row.Version, Content: row.Content}
	}
	return docs, nil
}

func (repository *Repository) ReadMemoryDocument(ctx context.Context, s application.AuthContext, slot string) (*application.MemoryDocument, error) {
	row, err := repository.queries.ReadMemoryDocument(ctx, sqlc.ReadMemoryDocumentParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID, Slot: slot})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &application.MemoryDocument{Slot: slot, Version: row.Version, Content: row.Content}, nil
}

func (repository *Repository) WriteMemoryDocument(ctx context.Context, s application.AuthContext, d application.MemoryDocument) (string, error) {
	var version string
	var err error
	if d.Content == "" {
		version, err = repository.queries.ClearMemoryTopic(ctx, sqlc.ClearMemoryTopicParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID, Slot: d.Slot, ExpectedVersion: d.Version})
	} else if d.Version == "" {
		version, err = repository.queries.CreateMemoryDocument(ctx, sqlc.CreateMemoryDocumentParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID, Slot: d.Slot, Content: d.Content})
	} else {
		version, err = repository.queries.ReplaceMemoryDocument(ctx, sqlc.ReplaceMemoryDocumentParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID, Slot: d.Slot, ExpectedVersion: d.Version, Content: d.Content})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return version, err
}

func (repository *Repository) DeleteMemoryDocument(ctx context.Context, s application.AuthContext, version string) (bool, error) {
	n, err := repository.queries.DeleteMemoryDocument(ctx, sqlc.DeleteMemoryDocumentParams{TenantID: s.TenantID, WorkspaceID: s.WorkspaceID, UserID: s.UserID, ExpectedVersion: version})
	return n == 1, err
}
