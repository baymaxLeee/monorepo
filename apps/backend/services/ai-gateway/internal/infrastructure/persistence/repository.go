package persistence

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/application"
	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/persistence/sqlc"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Repository struct{ pool *pgxpool.Pool }

func NewFromPool(pool *pgxpool.Pool) *Repository { return &Repository{pool: pool} }

type ErrorClassifier struct{}

func (ErrorClassifier) IsNotFound(err error) bool { return errors.Is(err, pgx.ErrNoRows) }

func Connect(ctx context.Context, databaseURL string) (*Repository, error) {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, fmt.Errorf("open AI Gateway database: %w", err)
	}
	if err = pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping AI Gateway database: %w", err)
	}
	return &Repository{pool: pool}, nil
}
func (r *Repository) Close()                         { r.pool.Close() }
func (r *Repository) Ping(ctx context.Context) error { return r.pool.Ping(ctx) }

func (r *Repository) Reserve(ctx context.Context, input application.ReserveInput) (domain.Attempt, domain.Balance, error) {
	if input.UserID == "" || input.IdempotencyKey == "" || input.OperationID == "" || input.AttemptID == "" || input.ProviderID == "" || input.EstimatedTokens <= 0 {
		return domain.Attempt{}, domain.Balance{}, domain.ErrInvalidAttempt
	}
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	if _, err = q.GetAttemptByIdempotencyKey(ctx, input.IdempotencyKey); err == nil {
		return domain.Attempt{}, domain.Balance{}, domain.ErrInvalidAttempt
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return domain.Attempt{}, domain.Balance{}, err
	}
	policy, err := q.GetUserQuotaPolicy(ctx, input.UserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Attempt{}, domain.Balance{}, domain.ErrQuotaMissing
	}
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	start, end := calendarMonth(input.Now)
	window, err := q.EnsureQuotaWindow(ctx, sqlc.EnsureQuotaWindowParams{ID: uuid.NewString(), SubjectID: input.UserID, PeriodStart: ts(start), PeriodEnd: ts(end), CreatedAt: ts(input.Now)})
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	window, err = q.LockQuotaWindow(ctx, window.ID)
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	rows, err := q.AddReservedTokens(ctx, sqlc.AddReservedTokensParams{ID: window.ID, ReservedTokens: input.EstimatedTokens, UpdatedAt: ts(input.Now), UsedTokens: policy.LimitTokens})
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	if rows != 1 {
		return domain.Attempt{}, balance(policy.LimitTokens, window), domain.ErrQuotaExceeded
	}
	row, err := q.InsertAttempt(ctx, sqlc.InsertAttemptParams{ID: uuid.NewString(), IdempotencyKey: input.IdempotencyKey, OperationID: input.OperationID, CallerAttemptID: input.AttemptID, UserID: input.UserID, Column6: input.TenantID, Column7: input.WorkspaceID, Column8: input.ProductKey, ProviderID: input.ProviderID, Model: input.Model, CallKind: input.CallKind, QuotaWindowID: window.ID, EstimatedTokens: input.EstimatedTokens, CreatedAt: ts(input.Now)})
	if err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Attempt{}, domain.Balance{}, err
	}
	window.ReservedTokens += input.EstimatedTokens
	return attemptFromRow(row), balance(policy.LimitTokens, window), nil
}

func (r *Repository) Capture(ctx context.Context, attempt domain.Attempt, now time.Time) error {
	rows, err := sqlc.New(r.pool).CaptureAttempt(ctx, sqlc.CaptureAttemptParams{ID: attempt.ID, CapturedAt: ts(now)})
	if err != nil {
		return err
	}
	if rows != 1 {
		return domain.ErrInvalidAttempt
	}
	return nil
}

func (r *Repository) TouchCaptured(ctx context.Context, attempt domain.Attempt, now time.Time) error {
	rows, err := sqlc.New(r.pool).TouchCapturedAttempt(ctx, sqlc.TouchCapturedAttemptParams{ID: attempt.ID, LastActiveAt: ts(now)})
	if err != nil {
		return err
	}
	if rows != 1 {
		return domain.ErrInvalidAttempt
	}
	return nil
}

func (r *Repository) Settle(ctx context.Context, attempt domain.Attempt, usage domain.Usage, exact bool, now time.Time) (domain.Balance, error) {
	charged := usage.ChargedTokens()
	if !exact {
		charged = attempt.EstimatedTokens
	}
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return domain.Balance{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	if _, err = q.LockAttempt(ctx, attempt.ID); err != nil {
		return domain.Balance{}, err
	}
	window, err := q.LockQuotaWindow(ctx, attempt.QuotaWindowID)
	if err != nil {
		return domain.Balance{}, err
	}
	rows, err := q.SettleAttempt(ctx, sqlc.SettleAttemptParams{ID: attempt.ID, InputTokens: &usage.InputTokens, OutputTokens: &usage.OutputTokens, CacheReadTokens: &usage.CacheReadTokens, ChargedTokens: &charged, UsageExact: &exact, SettledAt: ts(now)})
	if err != nil {
		return domain.Balance{}, err
	}
	if rows != 1 {
		return domain.Balance{}, domain.ErrInvalidAttempt
	}
	rows, err = q.SettleQuotaWindow(ctx, sqlc.SettleQuotaWindowParams{ID: window.ID, ReservedTokens: attempt.EstimatedTokens, UsedTokens: charged, UpdatedAt: ts(now)})
	if err != nil {
		return domain.Balance{}, err
	}
	if rows != 1 {
		return domain.Balance{}, domain.ErrInvalidAttempt
	}
	policy, err := q.GetUserQuotaPolicy(ctx, attempt.UserID)
	if err != nil {
		return domain.Balance{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Balance{}, err
	}
	window.ReservedTokens -= attempt.EstimatedTokens
	window.UsedTokens += charged
	return balance(policy.LimitTokens, window), nil
}

func (r *Repository) Release(ctx context.Context, attempt domain.Attempt, now time.Time) error {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	if _, err = q.LockAttempt(ctx, attempt.ID); err != nil {
		return err
	}
	if _, err = q.LockQuotaWindow(ctx, attempt.QuotaWindowID); err != nil {
		return err
	}
	rows, err := q.ReleaseAttempt(ctx, sqlc.ReleaseAttemptParams{ID: attempt.ID, ReleasedAt: ts(now)})
	if err != nil {
		return err
	}
	if rows != 1 {
		return domain.ErrInvalidAttempt
	}
	rows, err = q.ReleaseReservedTokens(ctx, sqlc.ReleaseReservedTokensParams{ID: attempt.QuotaWindowID, ReservedTokens: attempt.EstimatedTokens, UpdatedAt: ts(now)})
	if err != nil {
		return err
	}
	if rows != 1 {
		return domain.ErrInvalidAttempt
	}
	return tx.Commit(ctx)
}

func (r *Repository) ReconcileStaleAttempts(ctx context.Context, cutoff, now time.Time, batchSize int32) (domain.Reconciliation, error) {
	if batchSize <= 0 {
		return domain.Reconciliation{}, domain.ErrInvalidAttempt
	}
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return domain.Reconciliation{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	rows, err := q.ListStaleOpenAttempts(ctx, sqlc.ListStaleOpenAttemptsParams{Cutoff: ts(cutoff), BatchSize: batchSize})
	if err != nil {
		return domain.Reconciliation{}, err
	}
	result := domain.Reconciliation{}
	for _, row := range rows {
		if _, err = q.LockQuotaWindow(ctx, row.QuotaWindowID); err != nil {
			return domain.Reconciliation{}, err
		}
		switch row.Status {
		case "reserved":
			changed, releaseErr := q.ReleaseAttempt(ctx, sqlc.ReleaseAttemptParams{ID: row.ID, ReleasedAt: ts(now)})
			if releaseErr != nil || changed != 1 {
				return domain.Reconciliation{}, errors.Join(releaseErr, domain.ErrInvalidAttempt)
			}
			changed, releaseErr = q.ReleaseReservedTokens(ctx, sqlc.ReleaseReservedTokensParams{ID: row.QuotaWindowID, ReservedTokens: row.EstimatedTokens, UpdatedAt: ts(now)})
			if releaseErr != nil || changed != 1 {
				return domain.Reconciliation{}, errors.Join(releaseErr, domain.ErrInvalidAttempt)
			}
			result.ReleasedReserved++
		case "captured":
			zero, exact, charged := int64(0), false, row.EstimatedTokens
			changed, settleErr := q.SettleAttempt(ctx, sqlc.SettleAttemptParams{ID: row.ID, InputTokens: &zero, OutputTokens: &zero, CacheReadTokens: &zero, ChargedTokens: &charged, UsageExact: &exact, SettledAt: ts(now)})
			if settleErr != nil || changed != 1 {
				return domain.Reconciliation{}, errors.Join(settleErr, domain.ErrInvalidAttempt)
			}
			changed, settleErr = q.SettleQuotaWindow(ctx, sqlc.SettleQuotaWindowParams{ID: row.QuotaWindowID, ReservedTokens: row.EstimatedTokens, UsedTokens: row.EstimatedTokens, UpdatedAt: ts(now)})
			if settleErr != nil || changed != 1 {
				return domain.Reconciliation{}, errors.Join(settleErr, domain.ErrInvalidAttempt)
			}
			result.SettledCaptured++
		default:
			return domain.Reconciliation{}, domain.ErrInvalidAttempt
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Reconciliation{}, err
	}
	return result, nil
}

func (r *Repository) Balance(ctx context.Context, userID string, now time.Time) (domain.Balance, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return domain.Balance{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	policy, err := sqlc.New(tx).GetUserQuotaPolicy(ctx, userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Balance{}, domain.ErrQuotaMissing
	}
	if err != nil {
		return domain.Balance{}, err
	}
	start, end := calendarMonth(now)
	window, err := sqlc.New(tx).EnsureQuotaWindow(ctx, sqlc.EnsureQuotaWindowParams{ID: uuid.NewString(), SubjectID: userID, PeriodStart: ts(start), PeriodEnd: ts(end), CreatedAt: ts(now)})
	if err != nil {
		return domain.Balance{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Balance{}, err
	}
	return balance(policy.LimitTokens, window), nil
}

func (r *Repository) EnsureDefaultPolicy(ctx context.Context, limit int64, now time.Time) error {
	_, err := sqlc.New(r.pool).InsertDefaultQuotaPolicy(ctx, sqlc.InsertDefaultQuotaPolicyParams{ID: uuid.NewString(), LimitTokens: limit, CreatedAt: ts(now)})
	return err
}
func (r *Repository) SetUserLimit(ctx context.Context, userID string, limit int64, now time.Time) (domain.Balance, error) {
	if userID == "" || limit < 0 {
		return domain.Balance{}, domain.ErrQuotaMissing
	}
	if _, err := sqlc.New(r.pool).UpsertUserQuotaPolicy(ctx, sqlc.UpsertUserQuotaPolicyParams{ID: uuid.NewString(), SubjectID: userID, LimitTokens: limit, CreatedAt: ts(now)}); err != nil {
		return domain.Balance{}, err
	}
	return r.Balance(ctx, userID, now)
}

func calendarMonth(now time.Time) (time.Time, time.Time) {
	now = now.UTC()
	start := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	return start, start.AddDate(0, 1, 0)
}
func ts(value time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: value.UTC(), Valid: true}
}
func balance(limit int64, row sqlc.QuotaWindow) domain.Balance {
	remaining := limit - row.UsedTokens - row.ReservedTokens
	if remaining < 0 {
		remaining = 0
	}
	return domain.Balance{LimitTokens: limit, UsedTokens: row.UsedTokens, ReservedTokens: row.ReservedTokens, RemainingTokens: remaining, PeriodStart: row.PeriodStart.Time, PeriodEnd: row.PeriodEnd.Time}
}
func attemptFromRow(row sqlc.LlmAttempt) domain.Attempt {
	return domain.Attempt{ID: row.ID, IdempotencyKey: row.IdempotencyKey, OperationID: row.OperationID, AttemptID: row.CallerAttemptID, UserID: row.UserID, ProviderID: row.ProviderID, Model: row.Model, CallKind: row.CallKind, EstimatedTokens: row.EstimatedTokens, QuotaWindowID: row.QuotaWindowID, Status: row.Status, WindowStart: row.CreatedAt.Time}
}
