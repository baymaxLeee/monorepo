package application

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

type Repository interface {
	Ping(context.Context) error
	Close()
	ProviderRepository
	Reserve(context.Context, ReserveInput) (domain.Attempt, domain.Balance, error)
	Capture(context.Context, domain.Attempt, time.Time) error
	TouchCaptured(context.Context, domain.Attempt, time.Time) error
	Settle(context.Context, domain.Attempt, domain.Usage, bool, time.Time) (domain.Balance, error)
	Release(context.Context, domain.Attempt, time.Time) error
	Balance(context.Context, string, time.Time) (domain.Balance, error)
	EnsureDefaultPolicy(context.Context, int64, time.Time) error
	SetUserLimit(context.Context, string, int64, time.Time) (domain.Balance, error)
}

type AttemptReconciler interface {
	ReconcileStaleAttempts(context.Context, time.Time, time.Time, int32) (domain.Reconciliation, error)
}

type ProviderRepository interface {
	List(context.Context, string, string) ([]domain.Provider, error)
	Get(context.Context, string, string, string) (domain.Provider, error)
	Default(context.Context, string, string) (domain.Provider, error)
	ByKind(context.Context, string, string, string) (domain.Provider, error)
	Create(context.Context, domain.Provider, bool) (domain.Provider, error)
	Delete(context.Context, string, string, string) (bool, error)
	BulkDelete(context.Context, []string, string, string) (int64, error)
	Save(context.Context, domain.Provider) (domain.Provider, error)
	SetDefault(context.Context, string, string, string) (domain.Provider, error)
	ReconcileSystemSeeds(context.Context, []domain.Provider) error
}

type SecretCipher interface {
	Encrypt(string) (string, error)
	Decrypt(string) (string, error)
}
type Cipher = SecretCipher

type ErrorClassifier interface{ IsNotFound(error) bool }
type ProviderProbe interface {
	Probe(context.Context, ProviderProbeRequest) ProviderProbeResult
}
type ProviderProbeRequest struct{ Kind, BaseURL, APIKey, Model string }
type ProviderProbeResult struct {
	OK            bool
	LatencyMS     *int
	Sample, Error *string
}

type ProviderTransport interface {
	Do(*http.Request) (*http.Response, error)
}

type Clock interface{ Now() time.Time }

type ReserveInput struct {
	IdempotencyKey, OperationID, AttemptID    string
	UserID, TenantID, WorkspaceID, ProductKey string
	ProviderID, Model, CallKind               string
	EstimatedTokens                           int64
	Now                                       time.Time
}

type ProxyInput struct {
	ExpectedBinding string
	Stateless       bool
	OnCapture       func()
	OnFirstOutput   func()
	OnFirstText     func()
	ReserveInput
	Body          []byte
	RequestHeader http.Header
	StartResponse func(int, http.Header)
	Downstream    io.Writer
	Flush         func()
	Context       context.Context
}

type ProxyResult struct {
	Status  int
	Header  http.Header
	Balance domain.Balance
}

type MediaProxyInput struct {
	Context                                                       context.Context
	ProviderID, TenantID, WorkspaceID, ExpectedKind, Path, Method string
	Body                                                          []byte
	RequestHeader                                                 http.Header
	StartResponse                                                 func(int, http.Header)
	Downstream                                                    io.Writer
}
