package domain

import (
	"errors"
	"time"
)

var (
	ErrQuotaExceeded  = errors.New("user token quota exceeded")
	ErrQuotaMissing   = errors.New("user token quota is not configured")
	ErrInvalidAttempt = errors.New("LLM attempt identity is invalid")
)

type Usage struct {
	InputTokens     int64
	OutputTokens    int64
	CacheReadTokens int64
}

func (usage Usage) ChargedTokens() int64 {
	return usage.InputTokens + usage.OutputTokens
}

type Attempt struct {
	ID, IdempotencyKey, OperationID, AttemptID string
	UserID, TenantID, WorkspaceID, ProductKey  string
	ProviderID, Model, CallKind                string
	EstimatedTokens                            int64
	QuotaWindowID, Status                      string
	WindowStart, WindowEnd                     time.Time
}

type Balance struct {
	LimitTokens     int64     `json:"limitTokens"`
	UsedTokens      int64     `json:"usedTokens"`
	ReservedTokens  int64     `json:"reservedTokens"`
	RemainingTokens int64     `json:"remainingTokens"`
	PeriodStart     time.Time `json:"periodStart"`
	PeriodEnd       time.Time `json:"periodEnd"`
}

type Reconciliation struct {
	ReleasedReserved int
	SettledCaptured  int
}
