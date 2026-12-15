-- Chat v1.0.0 fresh-install baseline.
-- Chat owns product metadata and a durable mapping saga only. Runtime owns the
-- Session journal, Turns, Items, tools, files, approvals and execution state.

CREATE TABLE conversations (
    id varchar(32) PRIMARY KEY,
    state varchar(20) NOT NULL DEFAULT 'creating',
    operation varchar(20) NOT NULL,
    runtime_session_id varchar(32) UNIQUE,
    create_request_id varchar(64) NOT NULL,
    create_fingerprint varchar(64) NOT NULL,
    runtime_request jsonb NOT NULL,
    source_conversation_id varchar(32),
    source_message_id varchar(32),
    user_id varchar(128) NOT NULL,
    tenant_id varchar(128) NOT NULL,
    workspace_id varchar(128) NOT NULL,
    title varchar(200) NOT NULL DEFAULT '',
    plugin_selections_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz NOT NULL,
    last_error text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    plugin_bindings_source varchar(32) NOT NULL,
    CONSTRAINT conversations_plugin_bindings_provenance_check CHECK (
        (jsonb_array_length(plugin_selections_json) = 0 AND plugin_bindings_source = 'none')
        OR (jsonb_array_length(plugin_selections_json) > 0 AND plugin_bindings_source = 'trusted-canvas-host')
    ),
    CONSTRAINT conversations_state_check CHECK (state IN ('creating', 'ready', 'deleting')),
    CONSTRAINT conversations_operation_check CHECK (operation IN ('create', 'fork')),
    CONSTRAINT conversations_plugin_selections_check CHECK (
        jsonb_typeof(plugin_selections_json) = 'array'
        AND jsonb_array_length(plugin_selections_json) <= 16
    ),
    CONSTRAINT conversations_runtime_binding_check CHECK (
        (state = 'creating') OR runtime_session_id IS NOT NULL
    ),
    CONSTRAINT conversations_fork_source_check CHECK (
        (operation = 'create' AND source_conversation_id IS NULL AND source_message_id IS NULL)
        OR (operation = 'fork' AND source_conversation_id IS NOT NULL AND source_message_id IS NOT NULL)
    )
);

CREATE INDEX ix_conversations_scope_updated
    ON conversations (tenant_id, workspace_id, user_id, updated_at DESC, id DESC)
    WHERE state = 'ready';

CREATE INDEX ix_conversations_reconcile
    ON conversations (state, next_attempt_at, created_at)
    WHERE state IN ('creating', 'deleting');

CREATE UNIQUE INDEX ux_conversations_create_request
    ON conversations (tenant_id, workspace_id, user_id, create_request_id);

-- Product memory belongs to Chat's authenticated business scope. Runtime only
-- receives the selected memory content in a frozen Turn capability.
CREATE TABLE user_memories (
    id varchar(32) PRIMARY KEY,
    tenant_id varchar(128) NOT NULL,
    workspace_id varchar(128) NOT NULL,
    user_id varchar(128) NOT NULL,
    category varchar(40) NOT NULL,
    content text NOT NULL,
    source varchar(80) NOT NULL DEFAULT 'agent',
    confidence integer NOT NULL DEFAULT 80 CHECK (confidence BETWEEN 0 AND 100),
    status varchar(20) NOT NULL DEFAULT 'active',
    reason text,
    origin_turn_id varchar(32),
    supersedes_id varchar(32),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CONSTRAINT user_memories_category_check CHECK (
        category IN ('preference', 'profile', 'project', 'instruction')
    ),
    CONSTRAINT user_memories_status_check CHECK (
        status IN ('pending', 'active', 'rejected', 'superseded')
    )
);

CREATE INDEX ix_user_memories_scope_status
    ON user_memories (tenant_id, workspace_id, user_id, status, created_at);

CREATE TABLE message_feedback (
    conversation_id varchar(32) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id text NOT NULL,
    user_id varchar(128) NOT NULL,
    rating text NOT NULL CHECK (rating IN ('up', 'down')),
    turn_id varchar(128),
    provider_id varchar(32),
    model varchar(200),
    updated_at timestamptz NOT NULL DEFAULT now(),
    tenant_id varchar(128) NOT NULL,
    workspace_id varchar(128) NOT NULL,
    PRIMARY KEY (tenant_id, workspace_id, user_id, conversation_id, message_id)
);

CREATE TABLE message_feedback_outbox (
    version bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payload jsonb NOT NULL
);

CREATE FUNCTION message_feedback_event(f message_feedback, value text)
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
