-- Historical device feedback must never be re-published by the cloud product.
LOCK TABLE message_feedback, message_feedback_outbox IN ACCESS EXCLUSIVE MODE;
CREATE TABLE archived_device_feedback AS
    SELECT * FROM message_feedback WHERE mode = 'local';
CREATE TABLE archived_device_feedback_events AS
    SELECT * FROM message_feedback_outbox WHERE payload->>'mode' = 'local';
ALTER TABLE message_feedback DISABLE TRIGGER message_feedback_export;
DELETE FROM message_feedback WHERE mode = 'local';
DELETE FROM message_feedback_outbox WHERE payload->>'mode' = 'local';

ALTER TABLE message_feedback
    DROP CONSTRAINT message_feedback_pkey,
    DROP COLUMN mode,
    DROP COLUMN session_id,
    ALTER COLUMN conversation_id SET NOT NULL,
    ADD PRIMARY KEY (tenant_id, workspace_id, user_id, conversation_id, message_id);

CREATE OR REPLACE FUNCTION message_feedback_event(f message_feedback, value text)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_object(
        'feedback_id', encode(sha256(convert_to(jsonb_build_array(f.tenant_id, f.workspace_id,
            f.user_id, 'cloud', f.conversation_id, f.message_id)::text, 'UTF8')), 'hex'),
        'mode', 'cloud', 'session_id', f.conversation_id, 'message_id', f.message_id,
        'tenant_id', f.tenant_id, 'workspace_id', f.workspace_id,
        'rating', value, 'turn_id', f.turn_id, 'provider_id', f.provider_id, 'model', f.model,
        'changed_at_ms', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
    )
$$;
ALTER TABLE message_feedback ENABLE TRIGGER message_feedback_export;
