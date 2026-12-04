ALTER TABLE conversations RENAME COLUMN runtime_thread_id TO runtime_session_id;
ALTER TABLE conversations RENAME CONSTRAINT conversations_runtime_thread_id_key TO conversations_runtime_session_id_key;
ALTER TABLE message_feedback RENAME COLUMN thread_id TO target_id;

CREATE OR REPLACE FUNCTION message_feedback_event(f message_feedback, value text)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_object(
        'feedback_id', encode(sha256(convert_to(jsonb_build_array(f.tenant_id, f.workspace_id,
            f.user_id, f.mode, f.target_id, f.message_id)::text, 'UTF8')), 'hex'),
        'mode', f.mode, 'thread_id', f.target_id, 'message_id', f.message_id,
        'tenant_id', f.tenant_id, 'workspace_id', f.workspace_id,
        'rating', value, 'turn_id', f.turn_id, 'provider_id', f.provider_id, 'model', f.model,
        'changed_at_ms', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
    )
$$;

