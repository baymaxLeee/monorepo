package application

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
)

type FeedbackThread struct {
	AuthContext
	Mode, ThreadID string
}

type FeedbackTarget struct {
	ConversationID *string `json:"-"`
	TurnID         *string `json:"turn_id"`
	ProviderID     *string `json:"provider_id"`
	Model          *string `json:"model"`
}

type FeedbackRepository interface {
	ListFeedback(context.Context, FeedbackThread) (map[string]string, error)
	SaveFeedback(context.Context, FeedbackThread, string, string, FeedbackTarget) error
}

var feedbackID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func (service *Service) feedbackConversation(ctx context.Context, thread FeedbackThread) (*Conversation, error) {
	if !feedbackID.MatchString(thread.ThreadID) {
		return nil, BadRequest("invalid thread id")
	}
	switch thread.Mode {
	case "local":
		return nil, nil
	case "cloud":
		return service.requireReadyConversation(ctx, thread.AuthContext, thread.ThreadID)
	default:
		return nil, BadRequest("invalid execution mode")
	}
}

func (service *Service) ListFeedback(ctx context.Context, thread FeedbackThread) (map[string]string, error) {
	if _, err := service.feedbackConversation(ctx, thread); err != nil {
		return nil, err
	}
	return service.repository.ListFeedback(ctx, thread)
}

func (service *Service) SetFeedback(ctx context.Context, thread FeedbackThread, messageID, rating string, local *FeedbackTarget) error {
	if !feedbackID.MatchString(messageID) || (rating != "up" && rating != "down" && rating != "clear") {
		return BadRequest("invalid message feedback")
	}
	conversation, err := service.feedbackConversation(ctx, thread)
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
	return service.repository.SaveFeedback(ctx, thread, messageID, rating, target)
}
