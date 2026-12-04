package persistence

import (
	"context"
	"github.com/example/monorepo/chat/internal/application"
	"github.com/example/monorepo/chat/internal/infrastructure/persistence/sqlc"
)

func (repo *Repository) ListFeedback(ctx context.Context, t application.FeedbackSession) (map[string]string, error) {
	rows, err := repo.queries.ListMessageFeedback(ctx, sqlc.ListMessageFeedbackParams{TenantID: t.TenantID, WorkspaceID: t.WorkspaceID, UserID: t.UserID, Mode: t.Mode, SessionID: t.SessionID})
	if err != nil {
		return nil, err
	}
	ratings := make(map[string]string, len(rows))
	for _, r := range rows {
		ratings[r.MessageID] = r.Rating
	}
	return ratings, nil
}
func (repo *Repository) SaveFeedback(ctx context.Context, t application.FeedbackSession, id, rating string, target application.FeedbackTarget) error {
	if rating == "clear" {
		return repo.queries.ClearMessageFeedback(ctx, sqlc.ClearMessageFeedbackParams{TenantID: t.TenantID, WorkspaceID: t.WorkspaceID, UserID: t.UserID, Mode: t.Mode, SessionID: t.SessionID, MessageID: id})
	}
	return repo.queries.SetMessageFeedback(ctx, sqlc.SetMessageFeedbackParams{TenantID: t.TenantID, WorkspaceID: t.WorkspaceID, UserID: t.UserID, Mode: t.Mode, SessionID: t.SessionID, MessageID: id, Rating: rating, ConversationID: target.ConversationID, TurnID: target.TurnID, ProviderID: target.ProviderID, Model: target.Model})
}

// A failed or ambiguous insert keeps the batch pending. ClickHouse uses the same
// version on redelivery, including for a withdrawal or conversation deletion.
func (repo *Repository) ExportFeedback(ctx context.Context, write func(context.Context, []string) error) (int, error) {
	tx, err := repo.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	q := repo.queries.WithTx(tx)
	rows, err := q.ClaimFeedbackEvents(ctx)
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	events := make([]string, 0, len(rows))
	versions := make([]int64, 0, len(rows))
	for _, r := range rows {
		events = append(events, r.Event)
		versions = append(versions, r.Version)
	}
	if err := write(ctx, events); err != nil {
		return 0, err
	}
	if err := q.AcknowledgeFeedbackEvents(ctx, versions); err != nil {
		return 0, err
	}
	return len(rows), tx.Commit(ctx)
}
