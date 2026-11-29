package analytics

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type FeedbackWriter struct {
	endpoint string
	password string
	client   *http.Client
}

func NewFeedbackWriter(endpoint, password string) (*FeedbackWriter, error) {
	target, err := url.Parse(endpoint)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Host == "" || target.User != nil || password == "" {
		return nil, fmt.Errorf("feedback analytics requires a ClickHouse HTTP endpoint and writer password")
	}
	query := target.Query()
	query.Set("query", "INSERT INTO chat_analytics.feedback_events FORMAT JSONEachRow")
	query.Set("wait_end_of_query", "1")
	target.RawQuery = query.Encode()
	return &FeedbackWriter{endpoint: target.String(), password: password, client: &http.Client{Timeout: 10 * time.Second}}, nil
}

func (writer *FeedbackWriter) Write(ctx context.Context, events []string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, writer.endpoint, strings.NewReader(strings.Join(events, "\n")))
	if err != nil {
		return err
	}
	request.SetBasicAuth("chat_feedback", writer.password)
	response, err := writer.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, readErr := io.ReadAll(io.LimitReader(response.Body, 4096))
		if readErr != nil {
			return fmt.Errorf("feedback analytics returned HTTP %d (reading response: %w)", response.StatusCode, readErr)
		}
		detail := strings.TrimSpace(string(body))
		if detail != "" {
			return fmt.Errorf("feedback analytics returned HTTP %d: %s", response.StatusCode, detail)
		}
		return fmt.Errorf("feedback analytics returned HTTP %d", response.StatusCode)
	}
	_, err = io.Copy(io.Discard, response.Body)
	return err
}
