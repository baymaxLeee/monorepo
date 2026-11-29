package domain

import "time"

type Provider struct {
	ID, UserID, WorkspaceID, TenantID        string
	Model, Kind                              string
	ResponsesDialect                         *string
	BaseURL, APIKeyEncrypted                 string
	PricingJSON                              *string
	ContextWindow, MaxOutputTokens           int
	SupportsImageInput, IsDefault, IsEnabled bool
	CreatedAt, UpdatedAt                     time.Time
}
