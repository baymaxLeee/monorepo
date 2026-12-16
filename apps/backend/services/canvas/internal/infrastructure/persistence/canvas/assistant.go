package canvas

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/example/monorepo/canvas/internal/application/assistant"
	"github.com/example/monorepo/canvas/internal/infrastructure/persistence/sqlc"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func (r *Repository) LookupAssistant(ctx context.Context, scope sessionhost.AuthContext, project, canvas string) (assistant.Binding, error) {
	row, err := r.db.Queries(ctx).LookupAssistant(ctx, sqlc.LookupAssistantParams{ID: canvas, ProjectID: project, TenantID: scope.TenantID, WorkspaceID: &scope.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return assistant.Binding{}, assistant.ErrMissing
	}
	if err != nil {
		return assistant.Binding{}, err
	}
	b := assistant.Binding{CanvasID: row.CanvasID, Creation: row.Creation}
	if row.SessionID != nil {
		b.SessionID = *row.SessionID
	}
	return b, nil
}

func (r *Repository) ReserveAssistant(ctx context.Context, canvas, user string, creation json.RawMessage) error {
	return r.db.Queries(ctx).ReserveAssistant(ctx, sqlc.ReserveAssistantParams{CanvasID: canvas, CreatedBy: user, Creation: creation})
}

// Serialize initialization on the reservation only. Canvas graph writes never acquire this lock.
func (r *Repository) InitializeAssistant(ctx context.Context, id string, create func(context.Context, json.RawMessage) error) error {
	return r.db.WithinTransaction(ctx, func(ctx context.Context) error {
		q := r.db.Queries(ctx)
		frozen, err := q.LockAssistantCreation(ctx, id)
		if err != nil {
			return err
		}
		if len(frozen) == 0 {
			return nil
		}
		if err = create(ctx, frozen); err != nil {
			return err
		}
		return q.ConfirmAssistant(ctx, id)
	})
}

func (r *Repository) AssistantOwner(ctx context.Context, id string) (assistant.Binding, error) {
	row, err := r.db.Queries(ctx).AssistantOwner(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return assistant.Binding{}, assistant.ErrMissing
	}
	if err != nil {
		return assistant.Binding{}, err
	}
	if row.WorkspaceID == nil {
		return assistant.Binding{}, assistant.ErrMissing
	}
	return assistant.Binding{CanvasID: row.CanvasID, ProjectID: row.ProjectID, TenantID: row.TenantID, WorkspaceID: *row.WorkspaceID, SessionID: id}, nil
}
