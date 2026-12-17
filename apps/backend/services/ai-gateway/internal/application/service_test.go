package application

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

type heartbeatRepository struct {
	Repository
	touched chan struct{}
}

func (r heartbeatRepository) TouchCaptured(context.Context, domain.Attempt, time.Time) error {
	close(r.touched)
	return errors.New("database unavailable")
}

type fixedClock struct{ now time.Time }

func (c fixedClock) Now() time.Time { return c.now }

func TestCaptureHeartbeatCancelsProviderRequestWhenLeaseCannotBeMaintained(t *testing.T) {
	t.Parallel()
	repository := heartbeatRepository{touched: make(chan struct{})}
	service := Service{Repository: repository, Clock: fixedClock{now: time.Unix(1, 0)}, HeartbeatInterval: time.Millisecond}
	ctx, stop := service.maintainCapture(context.Background(), domain.Attempt{ID: "attempt-1"})
	defer stop()
	select {
	case <-repository.touched:
	case <-time.After(time.Second):
		t.Fatal("capture heartbeat was not attempted")
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("provider request context remained active after heartbeat failure")
	}
}

func TestForwardSSEPreservesStreamAndFindsTerminalUsage(t *testing.T) {
	raw := "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":12,\"output_tokens\":5,\"input_tokens_details\":{\"cached_tokens\":3}}}}\n\n"
	var output bytes.Buffer
	usage, exact, err := forwardSSE(strings.NewReader(raw), &output, nil)
	if err != nil || !exact {
		t.Fatalf("exact=%v err=%v", exact, err)
	}
	if output.String() != raw {
		t.Fatalf("stream changed: %q", output.String())
	}
	if usage.InputTokens != 12 || usage.OutputTokens != 5 || usage.CacheReadTokens != 3 {
		t.Fatalf("usage=%+v", usage)
	}
}

func TestRewriteModelKeepsResponsesPayload(t *testing.T) {
	raw, err := rewriteModel([]byte(`{"model":"logical-provider","input":"hello","stream":true}`), "ark-model")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte(`"model":"ark-model"`)) || !bytes.Contains(raw, []byte(`"input":"hello"`)) {
		t.Fatalf("body=%s", raw)
	}
}

type reservationProbe struct {
	Repository
	now time.Time
}

func (r *reservationProbe) Get(context.Context, string, string, string) (domain.Provider, error) {
	return domain.Provider{Kind: "chat", IsEnabled: true}, nil
}

func (r *reservationProbe) Reserve(_ context.Context, input ReserveInput) (domain.Attempt, domain.Balance, error) {
	r.now = input.Now
	return domain.Attempt{}, domain.Balance{}, domain.ErrQuotaExceeded
}

func TestQuotaAdmissionUsesServiceClock(t *testing.T) {
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	probe := &reservationProbe{}
	service := Service{Repository: probe, Clock: fixedClock{now: now}}
	_, err := service.ProxyResponses(ProxyInput{Context: context.Background()})
	if !errors.Is(err, domain.ErrQuotaExceeded) || !probe.now.Equal(now) {
		t.Fatalf("reserve time=%v, error=%v", probe.now, err)
	}
}

func TestRejectsIncompleteAndOversizedProviderResponses(t *testing.T) {
	var output bytes.Buffer
	broken := io.MultiReader(strings.NewReader("{"), iotest.ErrReader(io.ErrUnexpectedEOF))
	_, exact, err := forwardAndObserve(broken, &output, nil, "application/json")
	if !errors.Is(err, io.ErrUnexpectedEOF) || exact || output.Len() != 0 {
		t.Errorf("partial response emitted: %v %v %q", err, exact, output.String())
	}
	for _, s := range []string{strings.Repeat("x", ModelEventMaxBytes+1), strings.Repeat("data: x\n", ModelEventMaxBytes/8+1)} {
		if _, _, err := forwardSSE(strings.NewReader(s), io.Discard, nil); err == nil {
			t.Error("accepted oversized SSE event")
		}
	}
	if _, _, err := forwardAndObserve(strings.NewReader(strings.Repeat("x", (32<<20)+1)), io.Discard, nil, "application/json"); err == nil {
		t.Error("accepted oversized JSON")
	}
}

func TestForwardSSEObservesMultilineUsageAndDropsTruncatedSuffix(t *testing.T) {
	const complete = ": comment\r\ndata: {\"usage\":\r\ndata: {\"input_tokens\":2,\"output_tokens\":1}}\r\n\r\n"
	var output bytes.Buffer
	var flushed int
	usage, exact, err := forwardSSE(strings.NewReader(complete+"data: {"), &output, func() { flushed++ })
	if !errors.Is(err, io.ErrUnexpectedEOF) || !exact || usage.InputTokens != 2 || usage.OutputTokens != 1 || flushed != 1 || output.String() != complete {
		t.Fatalf("usage=%+v exact=%v err=%v flushed=%d output=%q", usage, exact, err, flushed, output.String())
	}
}
