CREATE TABLE message_feedback_outbox (
    version bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payload jsonb NOT NULL
);

CREATE FUNCTION message_feedback_event(f message_feedback, value text)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT jsonb_build_object(
        'feedback_id', encode(sha256(convert_to(jsonb_build_array(f.tenant_id, f.workspace_id,
            f.user_id, f.mode, f.thread_id, f.message_id)::text, 'UTF8')), 'hex'),
        'mode', f.mode, 'thread_id', f.thread_id, 'message_id', f.message_id,
        'tenant_id', f.tenant_id, 'workspace_id', f.workspace_id,
        'rating', value, 'turn_id', f.turn_id, 'provider_id', f.provider_id, 'model', f.model,
        'changed_at_ms', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
    )
$$;

CREATE FUNCTION queue_message_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        INSERT INTO message_feedback_outbox(payload) VALUES (message_feedback_event(OLD, 'clear'));
    ELSE
        INSERT INTO message_feedback_outbox(payload) VALUES (message_feedback_event(NEW, NEW.rating));
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER message_feedback_export AFTER INSERT OR UPDATE OR DELETE ON message_feedback
FOR EACH ROW EXECUTE FUNCTION queue_message_feedback();
INSERT INTO message_feedback_outbox(payload) SELECT message_feedback_event(f, f.rating) FROM message_feedback f;
