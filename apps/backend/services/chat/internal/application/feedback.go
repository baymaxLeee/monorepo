package application

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
)

type FeedbackSession struct {
	AuthContext
	SessionID string
}

type FeedbackTarget struct {
	TurnID     *string `json:"turn_id"`
	ProviderID *string `json:"provider_id"`
	Model      *string `json:"model"`
}

type FeedbackRepository interface {
	ListFeedback(context.Context, FeedbackSession) (map[string]string, error)
	SaveFeedback(context.Context, FeedbackSession, string, string, FeedbackTarget) error
}

var feedbackID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func (service *Service) feedbackConversation(ctx context.Context, scope FeedbackSession) (*Conversation, error) {
	if !feedbackID.MatchString(scope.SessionID) {
		return nil, BadRequest("invalid session id")
	}
	return service.requireReadyConversation(ctx, scope.AuthContext, scope.SessionID)
}

func (service *Service) ListFeedback(ctx context.Context, scope FeedbackSession) (map[string]string, error) {
	if _, err := service.feedbackConversation(ctx, scope); err != nil {
		return nil, err
	}
	return service.repository.ListFeedback(ctx, scope)
}

func (service *Service) SetFeedback(ctx context.Context, scope FeedbackSession, messageID, rating string) error {
	if !feedbackID.MatchString(messageID) || (rating != "up" && rating != "down" && rating != "clear") {
		return BadRequest("invalid message feedback")
	}
	conversation, err := service.feedbackConversation(ctx, scope)
	if err != nil {
		return err
	}
	var target FeedbackTarget
	response, err := service.runtime.Do(ctx, RuntimeRequest{Method: http.MethodGet, Path: conversation.binding().RuntimePath("/messages/" + messageID + "/feedback-target")})
	if err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return &RuntimeResponseError{Response: response}
	}
	defer response.Body.Close()
	if err := json.NewDecoder(response.Body).Decode(&target); err != nil {
		return err
	}
	return service.repository.SaveFeedback(ctx, scope, messageID, rating, target)
}
