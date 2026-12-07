package persistence

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/domain"
	"github.com/example/monorepo/ai-gateway/internal/infrastructure/persistence/sqlc"
	"github.com/jackc/pgx/v5"
)

func (r *Repository) List(ctx context.Context, workspaceID, tenantID string) ([]domain.Provider, error) {
	rows, err := sqlc.New(r.pool).ListProviders(ctx, sqlc.ListProvidersParams{WorkspaceID: workspaceID, TenantID: tenantID})
	if err != nil {
		return nil, err
	}
	out := make([]domain.Provider, len(rows))
	for i, row := range rows {
		out[i] = toProvider(row)
	}
	return out, nil
}
func (r *Repository) Get(ctx context.Context, id, workspaceID, tenantID string) (domain.Provider, error) {
	row, err := sqlc.New(r.pool).GetProvider(ctx, sqlc.GetProviderParams{ID: id, WorkspaceID: workspaceID, TenantID: tenantID})
	p := toProvider(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Provider{}, pgx.ErrNoRows
	}
	return p, err
}
func (r *Repository) Default(ctx context.Context, workspaceID, tenantID string) (domain.Provider, error) {
	row, err := sqlc.New(r.pool).GetDefaultProvider(ctx, sqlc.GetDefaultProviderParams{WorkspaceID: workspaceID, TenantID: tenantID})
	return toProvider(row), err
}
func (r *Repository) ByKind(ctx context.Context, workspaceID, tenantID, kind string) (domain.Provider, error) {
	row, err := sqlc.New(r.pool).GetProviderByKind(ctx, sqlc.GetProviderByKindParams{WorkspaceID: workspaceID, TenantID: tenantID, ProviderKind: kind})
	return toProvider(row), err
}
func (r *Repository) Create(ctx context.Context, p domain.Provider, replaceDefault bool) (domain.Provider, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return domain.Provider{}, err
	}
	defer tx.Rollback(ctx)
	if replaceDefault {
		if err = sqlc.New(tx).LockProviderDefaults(ctx, `model-provider-default:`+p.TenantID+`:`+p.WorkspaceID); err != nil {
			return domain.Provider{}, err
		}
		if err = sqlc.New(tx).ClearDefaultProvider(ctx, sqlc.ClearDefaultProviderParams{WorkspaceID: p.WorkspaceID, TenantID: p.TenantID}); err != nil {
			return domain.Provider{}, err
		}
	}
	now := time.Now().UTC()
	p.CreatedAt = now
	p.UpdatedAt = now
	row, err := sqlc.New(tx).CreateProvider(ctx, sqlc.CreateProviderParams{
		ID:                 p.ID,
		UserID:             p.UserID,
		WorkspaceID:        p.WorkspaceID,
		TenantID:           p.TenantID,
		Source:             p.Source,
		Model:              p.Model,
		ProviderKind:       p.Kind,
		ResponsesDialect:   p.ResponsesDialect,
		BaseUrl:            p.BaseURL,
		ApiKeyEnc:          p.APIKeyEncrypted,
		PricingJson:        p.PricingJSON,
		ContextWindow:      int32Pointer(p.ContextWindow),
		MaxOutputTokens:    int32Pointer(p.MaxOutputTokens),
		SupportsImageInput: p.SupportsImageInput,
		IsDefault:          p.IsDefault,
		IsEnabled:          p.IsEnabled,
		CreatedAt:          ts(p.CreatedAt),
		UpdatedAt:          ts(p.UpdatedAt),
	})
	p = toProvider(row)
	if err != nil {
		return domain.Provider{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Provider{}, err
	}
	return p, nil
}
func (r *Repository) Delete(ctx context.Context, id, workspaceID, tenantID string) (bool, error) {
	tag, err := sqlc.New(r.pool).DeleteProvider(ctx, sqlc.DeleteProviderParams{ID: id, WorkspaceID: workspaceID, TenantID: tenantID})
	return tag > 0, err
}
func (r *Repository) BulkDelete(ctx context.Context, ids []string, workspaceID, tenantID string) (int64, error) {
	tag, err := sqlc.New(r.pool).DeleteProviders(ctx, sqlc.DeleteProvidersParams{Ids: ids, WorkspaceID: workspaceID, TenantID: tenantID})
	return tag, err
}
func (r *Repository) Save(ctx context.Context, p domain.Provider) (domain.Provider, error) {
	row, err := sqlc.New(r.pool).SaveProvider(ctx, sqlc.SaveProviderParams{
		ID:                 p.ID,
		Model:              p.Model,
		ProviderKind:       p.Kind,
		ResponsesDialect:   p.ResponsesDialect,
		BaseUrl:            p.BaseURL,
		ApiKeyEnc:          p.APIKeyEncrypted,
		PricingJson:        p.PricingJSON,
		ContextWindow:      int32Pointer(p.ContextWindow),
		MaxOutputTokens:    int32Pointer(p.MaxOutputTokens),
		SupportsImageInput: p.SupportsImageInput,
		IsDefault:          p.IsDefault,
		IsEnabled:          p.IsEnabled,
		WorkspaceID:        p.WorkspaceID,
		TenantID:           p.TenantID,
	})
	return toProvider(row), err
}
func (r *Repository) SetDefault(ctx context.Context, id, workspaceID, tenantID string) (domain.Provider, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return domain.Provider{}, err
	}
	defer tx.Rollback(ctx)
	if err = sqlc.New(tx).LockProviderDefaults(ctx, `model-provider-default:`+tenantID+`:`+workspaceID); err != nil {
		return domain.Provider{}, err
	}
	_, err = sqlc.New(tx).LockProvider(ctx, sqlc.LockProviderParams{ID: id, WorkspaceID: workspaceID, TenantID: tenantID})
	if err != nil {
		return domain.Provider{}, err
	}
	if err = sqlc.New(tx).ClearDefaultProvider(ctx, sqlc.ClearDefaultProviderParams{WorkspaceID: workspaceID, TenantID: tenantID}); err != nil {
		return domain.Provider{}, err
	}
	row, err := sqlc.New(tx).SetDefaultProvider(ctx, id)
	p := toProvider(row)
	if err != nil {
		return domain.Provider{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.Provider{}, err
	}
	return p, nil
}

func (r *Repository) ReconcileSystemSeeds(ctx context.Context, providers []domain.Provider) error {
	if len(providers) == 0 {
		return errors.New("system provider seed cannot be empty")
	}
	scope := providers[0]
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := sqlc.New(tx)
	if err = queries.LockProviderDefaults(ctx, `model-provider-default:`+scope.TenantID+`:`+scope.WorkspaceID); err != nil {
		return err
	}
	ids := make([]string, 0, len(providers))
	for _, provider := range providers {
		if provider.TenantID != scope.TenantID || provider.WorkspaceID != scope.WorkspaceID || provider.Source != "system_seed" {
			return errors.New("system provider seed must have one scope and system_seed source")
		}
		ids = append(ids, provider.ID)
	}
	if err = queries.DeleteObsoleteSystemSeedProviders(ctx, sqlc.DeleteObsoleteSystemSeedProvidersParams{
		TenantID: scope.TenantID, WorkspaceID: scope.WorkspaceID, Ids: ids,
	}); err != nil {
		return err
	}
	if err = queries.ClearDefaultProvider(ctx, sqlc.ClearDefaultProviderParams{WorkspaceID: scope.WorkspaceID, TenantID: scope.TenantID}); err != nil {
		return err
	}
	now := time.Now().UTC()
	for _, provider := range providers {
		_, err = queries.UpsertSystemSeedProvider(ctx, sqlc.UpsertSystemSeedProviderParams{
			ID: provider.ID, UserID: provider.UserID, WorkspaceID: provider.WorkspaceID, TenantID: provider.TenantID,
			Model: provider.Model, ProviderKind: provider.Kind, ResponsesDialect: provider.ResponsesDialect,
			BaseUrl: provider.BaseURL, ApiKeyEnc: provider.APIKeyEncrypted, PricingJson: provider.PricingJSON,
			ContextWindow: int32Pointer(provider.ContextWindow), MaxOutputTokens: int32Pointer(provider.MaxOutputTokens),
			SupportsImageInput: provider.SupportsImageInput, IsDefault: provider.IsDefault, IsEnabled: provider.IsEnabled,
			CreatedAt: ts(now), UpdatedAt: ts(now),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("system provider seed ID %s collides with operator-owned provider", provider.ID)
		}
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func int32Pointer(value *int) *int32 {
	if value == nil {
		return nil
	}
	converted := int32(*value)
	return &converted
}

func intPointer(value *int32) *int {
	if value == nil {
		return nil
	}
	converted := int(*value)
	return &converted
}

func toProvider(row sqlc.ModelProvider) domain.Provider {
	value := domain.Provider{
		ID:                 row.ID,
		UserID:             row.UserID,
		WorkspaceID:        row.WorkspaceID,
		TenantID:           row.TenantID,
		Source:             row.Source,
		Model:              row.Model,
		Kind:               row.ProviderKind,
		ResponsesDialect:   row.ResponsesDialect,
		BaseURL:            row.BaseUrl,
		APIKeyEncrypted:    row.ApiKeyEnc,
		PricingJSON:        row.PricingJson,
		ContextWindow:      intPointer(row.ContextWindow),
		MaxOutputTokens:    intPointer(row.MaxOutputTokens),
		SupportsImageInput: row.SupportsImageInput,
		IsDefault:          row.IsDefault,
		IsEnabled:          row.IsEnabled,
		CreatedAt:          row.CreatedAt.Time,
		UpdatedAt:          row.UpdatedAt.Time,
	}
	return value
}
