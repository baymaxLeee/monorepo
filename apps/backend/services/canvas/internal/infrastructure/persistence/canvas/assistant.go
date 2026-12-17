package canvas

import (
	"context"
	"encoding/json"
	"errors"
	"time"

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

func (r *Repository) ClaimAssistant(ctx context.Context, id string, lease time.Duration) (string, error) {
	token, err := r.db.Queries(ctx).ClaimAssistantCreation(ctx, sqlc.ClaimAssistantCreationParams{SessionID: id, Seconds: lease.Seconds()})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return token, err
}

func (r *Repository) SettleAssistant(ctx context.Context, id, token string, confirmed bool) error {
	count, err := r.db.Queries(ctx).SettleAssistantCreation(ctx, sqlc.SettleAssistantCreationParams{SessionID: id, Token: token, Confirmed: confirmed})
	if err != nil {
		return err
	}
	if count != 1 {
		return errors.New("assistant initialization claim lost")
	}
	return nil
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
