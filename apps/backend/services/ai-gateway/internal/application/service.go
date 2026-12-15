package application

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

type Service struct {
	Repository        Repository
	Cipher            Cipher
	Transport         ProviderTransport
	Clock             Clock
	HeartbeatInterval time.Duration
}

func (service *Service) Balance(ctx context.Context, userID string) (domain.Balance, error) {
	return service.Repository.Balance(ctx, userID, service.Clock.Now())
}

func (service *Service) SetUserLimit(ctx context.Context, userID string, limit int64) (domain.Balance, error) {
	return service.Repository.SetUserLimit(ctx, userID, limit, service.Clock.Now())
}

func (service *Service) ProxyResponses(input ProxyInput) (ProxyResult, error) {
	return service.proxyTokenRequest(input, "/responses", "chat")
}
func (service *Service) ProxyEmbeddings(input ProxyInput, path string) (ProxyResult, error) {
	return service.proxyTokenRequest(input, path, "embedding")
}
func (service *Service) ProxyRerank(input ProxyInput) (ProxyResult, error) {
	return service.proxyTokenRequest(input, "/rerank", "rerank")
}
func (service *Service) proxyTokenRequest(input ProxyInput, path, expectedKind string) (ProxyResult, error) {
	provider, err := service.Repository.Get(input.Context, input.ProviderID, input.WorkspaceID, input.TenantID)
	if err != nil {
		return ProxyResult{}, fmt.Errorf("resolve provider: %w", err)
	}
	if !provider.IsEnabled || provider.Kind != expectedKind {
		return ProxyResult{}, fmt.Errorf("provider is not an enabled %s provider", expectedKind)
	}
	if (input.Stateless || input.ExpectedBinding != "") && input.ExpectedBinding != modelBinding(provider) {
		return ProxyResult{}, Conflict("model configuration changed")
	}
	if input.Stateless {
		input.Body, err = validateStateless(input.Body, provider)
		if err != nil {
			return ProxyResult{}, err
		}
	}
	input.Model = provider.Model
	input.ProviderID = provider.ID
	input.Now = service.Clock.Now()
	attempt, balance, err := service.Repository.Reserve(input.Context, input.ReserveInput)
	if err != nil {
		return ProxyResult{Balance: balance}, err
	}
	upstreamBody, err := rewriteModel(input.Body, provider.Model)
	if err != nil {
		_ = service.Repository.Release(context.WithoutCancel(input.Context), attempt, service.Clock.Now())
		return ProxyResult{}, err
	}
	apiKey, err := service.Cipher.Decrypt(provider.APIKeyEncrypted)
	if err != nil {
		_ = service.Repository.Release(context.WithoutCancel(input.Context), attempt, service.Clock.Now())
		return ProxyResult{}, fmt.Errorf("decrypt provider credential: %w", err)
	}
	target, err := providerURL(provider.BaseURL, path)
	if err != nil {
		_ = service.Repository.Release(context.WithoutCancel(input.Context), attempt, service.Clock.Now())
		return ProxyResult{}, err
	}
	request, err := http.NewRequestWithContext(input.Context, http.MethodPost, target, bytes.NewReader(upstreamBody))
	if err != nil {
		_ = service.Repository.Release(context.WithoutCancel(input.Context), attempt, service.Clock.Now())
		return ProxyResult{}, err
	}
	copySafeRequestHeaders(request.Header, input.RequestHeader)
	request.Header.Set("Authorization", "Bearer "+apiKey)
	request.Header.Set("Content-Type", "application/json")
	if err = service.Repository.Capture(input.Context, attempt, service.Clock.Now()); err != nil {
		_ = service.Repository.Release(context.WithoutCancel(input.Context), attempt, service.Clock.Now())
		return ProxyResult{}, err
	}
	requestContext, stopHeartbeat := service.maintainCapture(input.Context, attempt)
	defer stopHeartbeat()
	request = request.WithContext(requestContext)
	if input.OnCapture != nil {
		input.OnCapture()
	}
	response, err := service.Transport.Do(request)
	if err != nil {
		settled, settleErr := service.Repository.Settle(context.WithoutCancel(input.Context), attempt, domain.Usage{}, false, service.Clock.Now())
		return ProxyResult{Balance: settled}, errors.Join(fmt.Errorf("provider request: %w", err), settleErr)
	}
	defer response.Body.Close()
	if input.StartResponse != nil {
		input.StartResponse(response.StatusCode, response.Header)
	}
	var usage domain.Usage
	var exact bool
	var copyErr error
	if input.Stateless {
		if response.StatusCode != http.StatusOK || !strings.Contains(response.Header.Get("Content-Type"), "text/event-stream") {
			copyErr = NewError(http.StatusBadGateway, "AI_PROVIDER_UNAVAILABLE", "模型服务暂时不可用")
			if response.StatusCode >= 400 && response.StatusCode < 600 {
				copyErr = NewError(response.StatusCode, "AI_PROVIDER_REJECTED", "模型服务拒绝了请求")
			}
		} else {
			usage, exact, copyErr = forwardResponses(response.Body, input.Downstream, input.OnFirstOutput, input.OnFirstText)
		}
	} else {
		usage, exact, copyErr = forwardAndObserve(response.Body, input.Downstream, input.Flush, response.Header.Get("Content-Type"))
	}
	settled, settleErr := service.Repository.Settle(context.WithoutCancel(input.Context), attempt, usage, exact, service.Clock.Now())
	return ProxyResult{Status: response.StatusCode, Header: response.Header, Balance: settled}, errors.Join(copyErr, settleErr)
}

func (service *Service) maintainCapture(parent context.Context, attempt domain.Attempt) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	interval := service.HeartbeatInterval
	if interval <= 0 {
		interval = time.Minute
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				touchCtx, touchCancel := context.WithTimeout(context.Background(), 5*time.Second)
				err := service.Repository.TouchCaptured(touchCtx, attempt, service.Clock.Now())
				touchCancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	return ctx, func() { cancel(); <-done }
}

func (service *Service) ProxyMedia(input MediaProxyInput) (ProxyResult, error) {
	provider, err := service.Repository.Get(input.Context, input.ProviderID, input.WorkspaceID, input.TenantID)
	if err != nil {
		return ProxyResult{}, fmt.Errorf("resolve provider: %w", err)
	}
	if provider.Kind != input.ExpectedKind {
		return ProxyResult{}, fmt.Errorf("provider is not an enabled %s provider", input.ExpectedKind)
	}
	body := input.Body
	if len(body) > 0 {
		body, err = rewriteModel(body, provider.Model)
		if err != nil {
			return ProxyResult{}, err
		}
	}
	apiKey, err := service.Cipher.Decrypt(provider.APIKeyEncrypted)
	if err != nil {
		return ProxyResult{}, fmt.Errorf("decrypt provider credential: %w", err)
	}
	target, err := providerURL(provider.BaseURL, input.Path)
	if err != nil {
		return ProxyResult{}, err
	}
	request, err := http.NewRequestWithContext(input.Context, input.Method, target, bytes.NewReader(body))
	if err != nil {
		return ProxyResult{}, err
	}
	copySafeRequestHeaders(request.Header, input.RequestHeader)
	request.Header.Set("Authorization", "Bearer "+apiKey)
	if len(body) > 0 {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := service.Transport.Do(request)
	if err != nil {
		return ProxyResult{}, fmt.Errorf("provider request: %w", err)
	}
	defer response.Body.Close()
	if input.StartResponse != nil {
		input.StartResponse(response.StatusCode, response.Header)
	}
	_, copyErr := io.Copy(input.Downstream, response.Body)
	return ProxyResult{Status: response.StatusCode, Header: response.Header}, copyErr
}

func rewriteModel(raw []byte, model string) ([]byte, error) {
	value := map[string]any{}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, fmt.Errorf("invalid Responses request: %w", err)
	}
	value["model"] = model
	return json.Marshal(value)
}

func providerURL(raw, path string) (string, error) {
	value := strings.TrimRight(strings.TrimSpace(raw), "/")
	for _, suffix := range []string{"/contents/generations/tasks", "/images/generations", "/responses", "/embeddings/multimodal", "/embeddings"} {
		value = strings.TrimSuffix(value, suffix)
	}
	parsed, err := url.Parse(strings.TrimRight(value, "/") + "/" + strings.TrimLeft(path, "/"))
	if err != nil || parsed.Scheme != "https" && parsed.Scheme != "http" || parsed.Host == "" {
		return "", errors.New("provider base URL is invalid")
	}
	return parsed.String(), nil
}

func responsesURL(raw string) (string, error) { return providerURL(raw, "/responses") }

func copySafeRequestHeaders(target, source http.Header) {
	for _, name := range []string{"Accept", "User-Agent", "OpenAI-Beta", "X-Request-ID"} {
		for _, value := range source.Values(name) {
			target.Add(name, value)
		}
	}
}

type usageEnvelope struct {
	Type     string     `json:"type"`
	Usage    *usageJSON `json:"usage"`
	Response *struct {
		Usage *usageJSON `json:"usage"`
	} `json:"response"`
}
type usageJSON struct {
	InputTokens       int64 `json:"input_tokens"`
	OutputTokens      int64 `json:"output_tokens"`
	InputTokenDetails *struct {
		CachedTokens int64 `json:"cached_tokens"`
	} `json:"input_tokens_details"`
}

func forwardAndObserve(source io.Reader, target io.Writer, flush func(), contentType string) (domain.Usage, bool, error) {
	if strings.Contains(contentType, "text/event-stream") {
		return forwardSSE(source, target, flush)
	}
	raw, err := io.ReadAll(source)
	if len(raw) > 0 {
		_, err = target.Write(raw)
	}
	usage, exact := parseUsage(raw)
	return usage, exact, err
}

func forwardSSE(source io.Reader, target io.Writer, flush func()) (domain.Usage, bool, error) {
	buffer := make([]byte, 32*1024)
	pending := make([]byte, 0, 32*1024)
	var usage domain.Usage
	exact := false
	for {
		n, readErr := source.Read(buffer)
		if n > 0 {
			chunk := buffer[:n]
			if _, err := target.Write(chunk); err != nil {
				return usage, exact, err
			}
			if flush != nil {
				flush()
			}
			pending = append(pending, chunk...)
			for {
				index := bytes.IndexByte(pending, '\n')
				if index < 0 {
					break
				}
				line := strings.TrimSpace(string(pending[:index]))
				pending = pending[index+1:]
				if strings.HasPrefix(line, "data:") {
					if parsed, ok := parseUsage([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data:")))); ok {
						usage, exact = parsed, true
					}
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return usage, exact, nil
			}
			return usage, exact, readErr
		}
	}
}

func parseUsage(raw []byte) (domain.Usage, bool) {
	var value usageEnvelope
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil {
		return domain.Usage{}, false
	}
	usage := value.Usage
	if value.Response != nil && value.Response.Usage != nil {
		usage = value.Response.Usage
	}
	if usage == nil {
		return domain.Usage{}, false
	}
	result := domain.Usage{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
	if usage.InputTokenDetails != nil {
		result.CacheReadTokens = usage.InputTokenDetails.CachedTokens
	}
	return result, true
}
