package domain

type InvocationGrant struct {
	Binding             string `json:"binding"`
	Version             string `json:"version"`
	ProviderID          string `json:"provider_id"`
	UserID              string `json:"user_id"`
	TenantID            string `json:"tenant_id"`
	WorkspaceID         string `json:"workspace_id"`
	ProductKey          string `json:"product_key"`
	Audience            string `json:"audience"`
	MediaTaskManagement bool   `json:"media_task_management,omitempty"`
	ExpiresAtUnix       int64  `json:"expires_at_unix"`
}
