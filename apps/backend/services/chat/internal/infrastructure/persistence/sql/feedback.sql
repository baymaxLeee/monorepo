-- name: ListMessageFeedback :many
SELECT message_id, rating FROM message_feedback WHERE tenant_id = @tenant_id AND workspace_id = @workspace_id AND user_id = @user_id AND mode = @mode AND session_id = @session_id;

-- name: SetMessageFeedback :exec
INSERT INTO message_feedback (tenant_id, workspace_id, user_id, mode, session_id, conversation_id, message_id, rating, turn_id, provider_id, model)
VALUES (@tenant_id, @workspace_id, @user_id, @mode, @session_id, sqlc.narg(conversation_id), @message_id, @rating, sqlc.narg(turn_id), sqlc.narg(provider_id), sqlc.narg(model))
ON CONFLICT (tenant_id, workspace_id, user_id, mode, session_id, message_id) DO UPDATE
SET rating = excluded.rating,
    conversation_id = COALESCE(message_feedback.conversation_id, excluded.conversation_id),
    turn_id = COALESCE(message_feedback.turn_id, excluded.turn_id),
    provider_id = COALESCE(message_feedback.provider_id, excluded.provider_id),
    model = COALESCE(message_feedback.model, excluded.model),
    updated_at = now()
WHERE message_feedback.rating <> excluded.rating
   OR (message_feedback.conversation_id IS NULL AND excluded.conversation_id IS NOT NULL)
   OR (message_feedback.turn_id IS NULL AND excluded.turn_id IS NOT NULL)
   OR (message_feedback.provider_id IS NULL AND excluded.provider_id IS NOT NULL)
   OR (message_feedback.model IS NULL AND excluded.model IS NOT NULL);

-- name: ClearMessageFeedback :exec
DELETE FROM message_feedback WHERE tenant_id = @tenant_id AND workspace_id = @workspace_id AND user_id = @user_id AND mode = @mode AND session_id = @session_id AND message_id = @message_id;

-- name: ClaimFeedbackEvents :many
SELECT version, (payload || jsonb_build_object('version', version))::text AS event
FROM message_feedback_outbox ORDER BY version LIMIT 256 FOR UPDATE SKIP LOCKED;

-- name: AcknowledgeFeedbackEvents :exec
DELETE FROM message_feedback_outbox WHERE version = ANY(@versions::bigint[]);
