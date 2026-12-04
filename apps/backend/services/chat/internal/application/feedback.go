package application

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
)

type FeedbackSession struct {
	AuthContext
	Mode, SessionID string
}

type FeedbackTarget struct {
	ConversationID *string `json:"-"`
	TurnID         *string `json:"turn_id"`
	ProviderID     *string `json:"provider_id"`
	Model          *string `json:"model"`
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
	switch scope.Mode {
	case "local":
		return nil, nil
	case "cloud":
		return service.requireReadyConversation(ctx, scope.AuthContext, scope.SessionID)
	default:
		return nil, BadRequest("invalid execution mode")
	}
}

func (service *Service) ListFeedback(ctx context.Context, scope FeedbackSession) (map[string]string, error) {
	if _, err := service.feedbackConversation(ctx, scope); err != nil {
		return nil, err
	}
	return service.repository.ListFeedback(ctx, scope)
}

func (service *Service) SetFeedback(ctx context.Context, scope FeedbackSession, messageID, rating string, local *FeedbackTarget) error {
	if !feedbackID.MatchString(messageID) || (rating != "up" && rating != "down" && rating != "clear") {
		return BadRequest("invalid message feedback")
	}
	conversation, err := service.feedbackConversation(ctx, scope)
	if err != nil {
		return err
	}
	var target FeedbackTarget
	if local != nil {
		if conversation != nil || (local.TurnID != nil && !feedbackID.MatchString(*local.TurnID)) ||
			(local.ProviderID != nil && len(*local.ProviderID) > 32) || (local.Model != nil && len([]rune(*local.Model)) > 200) {
			return BadRequest("invalid local feedback attribution")
		}
		target = *local
	}
	if conversation != nil {
		response, err := service.runtime.Do(ctx, RuntimeRequest{Method: http.MethodGet, Path: runtimePath(*conversation, "/messages/"+messageID+"/feedback-target")})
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
		target.ConversationID = &conversation.ID
	}
	return service.repository.SaveFeedback(ctx, scope, messageID, rating, target)
}
