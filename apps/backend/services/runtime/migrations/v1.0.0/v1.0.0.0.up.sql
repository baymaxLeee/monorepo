-- Runtime v1.0.0 fresh-install baseline.
--
-- This release intentionally resets the pre-1.0 Session/Run/Message schema.
-- PostgreSQL is the authoritative append-only Thread/Turn/Item-version journal.
-- Current item rows, provider cursors and step traces are projections; recovery
-- boundaries and tool-effect rows are durable execution facts.
-- The migration runner owns the migration metadata tables and transaction.

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET client_min_messages = warning;
SET row_security = off;

-- Thread journal -------------------------------------------------------------

CREATE TABLE public.threads (
    id varchar(32) PRIMARY KEY,
    turn_sequence bigint NOT NULL DEFAULT 0 CHECK (turn_sequence >= 0),
    item_sequence bigint NOT NULL DEFAULT 0 CHECK (item_sequence >= 0),
    history_revision bigint NOT NULL DEFAULT 0 CHECK (history_revision >= 0),
    current_settings_revision bigint NOT NULL DEFAULT 1 CHECK (current_settings_revision > 0),
    sandbox_generation bigint NOT NULL DEFAULT 0 CHECK (sandbox_generation >= 0),
    selected_item_id varchar(32),
    create_request_id varchar(64) NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX ux_threads_create_request
    ON public.threads (create_request_id);
CREATE INDEX ix_threads_updated ON public.threads (updated_at);

CREATE TABLE public.thread_settings (
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision > 0),
    provider_id varchar(32) NOT NULL,
    model varchar(128) NOT NULL,
    reasoning_effort varchar(16) NOT NULL,
    authorization_mode varchar(24) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (thread_id, revision),
    CONSTRAINT thread_settings_reasoning_effort_check CHECK (
        reasoning_effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
    ),
    CONSTRAINT thread_settings_authorization_mode_check CHECK (
        authorization_mode IN ('ask-for-approval', 'risk-based-approval', 'full-access')
    )
);

CREATE INDEX ix_thread_settings_latest
    ON public.thread_settings (thread_id, revision DESC);

ALTER TABLE public.threads
    ADD CONSTRAINT fk_threads_current_settings
    FOREIGN KEY (id, current_settings_revision)
    REFERENCES public.thread_settings(thread_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE public.thread_turns (
    id varchar(32) PRIMARY KEY,
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    status varchar(20) NOT NULL,
    error text,
    input_item_id varchar(32),
    output_item_id varchar(32),
    input_tokens integer,
    output_tokens integer,
    cached_input_tokens integer,
    reasoning_tokens integer,
    total_tokens integer,
    duration_ms bigint CHECK (duration_ms >= 0),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    CONSTRAINT thread_turns_status_check CHECK (
        status IN ('running', 'cancel_requested', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted')
    ),
    CONSTRAINT thread_turns_token_usage_check CHECK (
        (input_tokens IS NULL OR input_tokens >= 0)
        AND (output_tokens IS NULL OR output_tokens >= 0)
        AND (cached_input_tokens IS NULL OR cached_input_tokens >= 0)
        AND (reasoning_tokens IS NULL OR reasoning_tokens >= 0)
        AND (total_tokens IS NULL OR total_tokens >= 0)
    ),
    CONSTRAINT ux_thread_turns_thread_id UNIQUE (thread_id, id),
    CONSTRAINT ux_thread_turns_thread_ordinal UNIQUE (thread_id, ordinal)
);

CREATE UNIQUE INDEX ux_thread_turns_one_active
    ON public.thread_turns (thread_id)
    WHERE status IN ('running', 'cancel_requested', 'waiting');
CREATE TABLE public.thread_items (
    id varchar(32) PRIMARY KEY,
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    turn_id varchar(32),
    feedback_turn_id varchar(32),
    feedback_provider_id varchar(32),
    feedback_model varchar(128),
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    role varchar(20) NOT NULL,
    content jsonb NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'ok',
    parent_item_id varchar(32),
    branch_index integer NOT NULL DEFAULT 0 CHECK (branch_index >= 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CONSTRAINT ux_thread_items_thread_id UNIQUE (thread_id, id),
    CONSTRAINT ux_thread_items_ordinal UNIQUE (thread_id, ordinal),
    CONSTRAINT thread_items_feedback_attribution_check CHECK (
        (feedback_turn_id IS NULL AND feedback_provider_id IS NULL AND feedback_model IS NULL)
        OR
        (feedback_turn_id IS NOT NULL AND feedback_provider_id IS NOT NULL AND feedback_model IS NOT NULL)
    ),
    CONSTRAINT fk_thread_items_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_thread_items_parent
        FOREIGN KEY (thread_id, parent_item_id)
        REFERENCES public.thread_items(thread_id, id) ON DELETE CASCADE
);

CREATE INDEX ix_thread_items_parent ON public.thread_items (parent_item_id);
CREATE INDEX ix_thread_items_turn_ordinal ON public.thread_items (turn_id, ordinal);
CREATE UNIQUE INDEX ux_thread_items_sibling_branch
    ON public.thread_items (thread_id, COALESCE(parent_item_id, ''), branch_index);

-- Immutable item bodies are the rollout authority. thread_items is the current
-- tree projection used for traversal and may be rebuilt from the latest version.
CREATE TABLE public.thread_item_versions (
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    item_id varchar(32) NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    content jsonb NOT NULL,
    status varchar(20) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (thread_id, item_id, revision)
);

CREATE INDEX ix_thread_item_versions_latest
    ON public.thread_item_versions (thread_id, item_id, revision DESC);

CREATE FUNCTION public.append_thread_item_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, public
AS $$
DECLARE
    durable_content jsonb;
    durable_status varchar(20);
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO public.thread_item_versions
            (thread_id, item_id, revision, content, status, created_at)
        VALUES
            (NEW.thread_id, NEW.id, NEW.revision, NEW.content, NEW.status, NEW.updated_at)
        ON CONFLICT (thread_id, item_id, revision) DO NOTHING;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.revision = OLD.revision THEN
            SELECT content, status INTO durable_content, durable_status
            FROM public.thread_item_versions
            WHERE thread_id = NEW.thread_id AND item_id = NEW.id AND revision = NEW.revision;
            IF durable_content IS DISTINCT FROM NEW.content OR durable_status IS DISTINCT FROM NEW.status THEN
                RAISE EXCEPTION 'thread item projection repair must use the durable version';
            END IF;
            RETURN NEW;
        END IF;
        IF NEW.revision <> OLD.revision + 1 THEN
            RAISE EXCEPTION 'thread item revision must advance exactly once';
        END IF;
    END IF;
    INSERT INTO public.thread_item_versions
        (thread_id, item_id, revision, content, status, created_at)
    VALUES
        (NEW.thread_id, NEW.id, NEW.revision, NEW.content, NEW.status, NEW.updated_at);
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_thread_items_append_version
    BEFORE INSERT OR UPDATE OF content, status, revision ON public.thread_items
    FOR EACH ROW EXECUTE FUNCTION public.append_thread_item_version();

ALTER TABLE public.threads
    ADD CONSTRAINT fk_threads_selected_item
    FOREIGN KEY (id, selected_item_id)
    REFERENCES public.thread_items(thread_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.thread_turns
    ADD CONSTRAINT fk_thread_turns_input_item
        FOREIGN KEY (thread_id, input_item_id)
        REFERENCES public.thread_items(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    ADD CONSTRAINT fk_thread_turns_output_item
        FOREIGN KEY (thread_id, output_item_id)
        REFERENCES public.thread_items(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE public.context_checkpoints (
    thread_id varchar(32) PRIMARY KEY REFERENCES public.threads(id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    covered_item_id varchar(32) NOT NULL,
    summary text NOT NULL,
    state_json jsonb NOT NULL,
    source_history_revision bigint NOT NULL CHECK (source_history_revision > 0),
    source_history_digest varchar(64) NOT NULL CHECK (source_history_digest ~ '^[a-f0-9]{64}$'),
    instruction_digest varchar(64) NOT NULL CHECK (instruction_digest ~ '^[a-f0-9]{64}$'),
    tool_catalog_digest varchar(64) NOT NULL CHECK (tool_catalog_digest ~ '^[a-f0-9]{64}$'),
    workspace_digest varchar(64) NOT NULL CHECK (workspace_digest ~ '^[a-f0-9]{64}$'),
    compactor_version varchar(64) NOT NULL,
    remote_binding text,
    estimated_tokens integer NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CONSTRAINT fk_context_checkpoints_item
        FOREIGN KEY (thread_id, covered_item_id)
        REFERENCES public.thread_items(thread_id, id) ON DELETE CASCADE
);

CREATE TABLE public.thread_files (
    id varchar(32) PRIMARY KEY,
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    title varchar(255) NOT NULL,
    filename varchar(255) NOT NULL,
    workspace_path varchar(1024) NOT NULL,
    workspace_state varchar(20) NOT NULL DEFAULT 'live',
    path_generation bigint NOT NULL DEFAULT 1 CHECK (path_generation > 0),
    media_type varchar(255) NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
    sha256 varchar(64) NOT NULL,
    idempotency_key varchar(255) NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    content_generation bigint NOT NULL DEFAULT 1 CHECK (content_generation > 0),
    content_etag varchar(32) NOT NULL,
    last_writer_type varchar(20) NOT NULL,
    last_writer_id varchar(128),
    CONSTRAINT ux_thread_files_thread_id UNIQUE (thread_id, id),
    CONSTRAINT thread_files_sha256_check CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    CONSTRAINT thread_files_workspace_state_check CHECK (workspace_state IN ('live', 'deleted')),
    CONSTRAINT thread_files_last_writer_type_check CHECK (last_writer_type IN ('unknown', 'user', 'agent')),
    CONSTRAINT thread_files_workspace_path_check CHECK (
        workspace_path LIKE '/workspace/%'
        AND workspace_path !~ E'[\\x00-\\x1f]'
        AND workspace_path !~ '(^|/)\\.{1,2}(/|$)'
    ),
    CONSTRAINT ux_thread_files_idempotency
        UNIQUE (thread_id, idempotency_key)
);

CREATE INDEX ix_thread_files_thread ON public.thread_files (thread_id, created_at);
CREATE INDEX ix_thread_files_asset_revision ON public.thread_files (asset_id, revision_id);
CREATE UNIQUE INDEX ux_thread_files_live_workspace_path
    ON public.thread_files (thread_id, workspace_path)
    WHERE workspace_state = 'live';

CREATE TABLE public.thread_file_save_operations (
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    operation_id varchar(80) NOT NULL,
    file_id varchar(32) NOT NULL,
    expected_etag varchar(34) NOT NULL,
    content_sha256 varchar(64) NOT NULL,
    operation_type varchar(20) NOT NULL,
    workspace_path varchar(1024),
    expected_path_generation bigint,
    writer_type varchar(20) NOT NULL,
    writer_id varchar(128) NOT NULL,
    status varchar(20) NOT NULL,
    lease_until timestamptz,
    result_json jsonb,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (thread_id, operation_id),
    CONSTRAINT fk_thread_file_save_operations_file
        FOREIGN KEY (thread_id, file_id)
        REFERENCES public.thread_files(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT thread_file_save_operations_sha256_check CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
    CONSTRAINT thread_file_save_operations_type_check CHECK (operation_type = 'update'),
    CONSTRAINT thread_file_save_operations_writer_check CHECK (writer_type IN ('user', 'agent')),
    CONSTRAINT thread_file_save_operations_status_check CHECK (status IN ('pending', 'succeeded', 'conflict')),
    CONSTRAINT thread_file_save_operations_generation_check CHECK (
        expected_path_generation IS NULL OR expected_path_generation > 0
    )
);

CREATE INDEX ix_thread_file_save_operations_file
    ON public.thread_file_save_operations (file_id, created_at);
CREATE INDEX ix_thread_file_save_operations_pending
    ON public.thread_file_save_operations (status, lease_until)
    WHERE status = 'pending';

-- Turn execution and recovery ------------------------------------------------

CREATE TABLE public.turn_plugin_snapshots (
    turn_id varchar(32) PRIMARY KEY REFERENCES public.thread_turns(id) ON DELETE CASCADE,
    snapshot_json jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT turn_plugin_snapshots_object_check CHECK (jsonb_typeof(snapshot_json) = 'object'),
    CONSTRAINT turn_plugin_snapshots_schema_check CHECK (snapshot_json ->> 'schemaVersion' = '1')
);

CREATE TABLE public.turn_attempts (
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    request_id varchar(64),
    request_fingerprint varchar(64),
    operation varchar(32) NOT NULL,
    target_item_id varchar(32),
    history_item_id varchar(32),
    history_revision bigint,
    settings_revision bigint NOT NULL CHECK (settings_revision > 0),
    next_settings_revision bigint NOT NULL CHECK (next_settings_revision > 0),
    status varchar(20) NOT NULL,
    error text,
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    PRIMARY KEY (turn_id, attempt_epoch),
    CONSTRAINT fk_turn_attempts_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_turn_attempts_target_item
        FOREIGN KEY (thread_id, target_item_id)
        REFERENCES public.thread_items(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_turn_attempts_history_item
        FOREIGN KEY (thread_id, history_item_id)
        REFERENCES public.thread_items(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_turn_attempts_settings
        FOREIGN KEY (thread_id, settings_revision)
        REFERENCES public.thread_settings(thread_id, revision)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_turn_attempts_next_settings
        FOREIGN KEY (thread_id, next_settings_revision)
        REFERENCES public.thread_settings(thread_id, revision)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT turn_attempts_status_check CHECK (
        status IN ('running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted')
    ),
    CONSTRAINT turn_attempts_operation_check CHECK (
        operation IN (
            'submit-message', 'edit-message', 'regenerate-message', 'tool-continuation',
            'internal', 'recovery'
        )
    ),
    CONSTRAINT turn_attempts_request_binding_check CHECK (
        (request_id IS NULL AND request_fingerprint IS NULL AND operation IN ('internal', 'recovery'))
        OR (request_id IS NOT NULL AND request_fingerprint IS NOT NULL
            AND operation NOT IN ('internal', 'recovery'))
    )
);

CREATE UNIQUE INDEX ux_turn_attempts_thread_request
    ON public.turn_attempts (thread_id, request_id);
CREATE INDEX ix_turn_attempts_turn_started
    ON public.turn_attempts (turn_id, started_at);
CREATE INDEX ix_turn_attempts_history_item
    ON public.turn_attempts (history_item_id);

CREATE TABLE public.turn_recovery_boundaries (
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    step_index integer NOT NULL CHECK (step_index >= -1),
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    history_item_id varchar(32) NOT NULL,
    history_revision bigint NOT NULL CHECK (history_revision > 0),
    settings_revision bigint NOT NULL CHECK (settings_revision > 0),
    history_digest varchar(64) NOT NULL CHECK (history_digest ~ '^[a-f0-9]{64}$'),
    instruction_digest varchar(64) NOT NULL CHECK (instruction_digest ~ '^[a-f0-9]{64}$'),
    tool_catalog_digest varchar(64) NOT NULL CHECK (tool_catalog_digest ~ '^[a-f0-9]{64}$'),
    workspace_digest varchar(64) NOT NULL CHECK (workspace_digest ~ '^[a-f0-9]{64}$'),
    compactor_version varchar(64) NOT NULL,
    remote_binding text,
    snapshot_json jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (turn_id, attempt_epoch, step_index),
    CONSTRAINT fk_turn_recovery_boundaries_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_turn_recovery_boundaries_history_item
        FOREIGN KEY (thread_id, history_item_id)
        REFERENCES public.thread_items(thread_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_turn_recovery_boundaries_settings
        FOREIGN KEY (thread_id, settings_revision)
        REFERENCES public.thread_settings(thread_id, revision)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT turn_recovery_boundaries_snapshot_check CHECK (
        jsonb_typeof(snapshot_json) = 'object'
        AND snapshot_json ->> 'schemaVersion' = '3'
    )
);

CREATE INDEX ix_turn_recovery_boundaries_thread
    ON public.turn_recovery_boundaries (thread_id, created_at);

CREATE TABLE public.turn_inputs (
    turn_id varchar(32) NOT NULL,
    id varchar(64) NOT NULL,
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    mode varchar(20) NOT NULL,
    text text NOT NULL,
    parts jsonb,
    state varchar(20) NOT NULL,
    step_number integer,
    reason text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (turn_id, id),
    CONSTRAINT fk_turn_inputs_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT turn_inputs_mode_check CHECK (mode IN ('follow-up', 'next-turn')),
    CONSTRAINT turn_inputs_state_check CHECK (
        state IN ('accepted', 'dispatching', 'delivered', 'not_delivered', 'unconfirmed')
    ),
    CONSTRAINT turn_inputs_step_check CHECK (step_number IS NULL OR step_number >= 0)
);

CREATE INDEX ix_turn_inputs_pending ON public.turn_inputs (turn_id, state, created_at);

CREATE TABLE public.turn_leases (
    thread_id varchar(32) PRIMARY KEY REFERENCES public.threads(id) ON DELETE CASCADE,
    turn_id varchar(32) NOT NULL UNIQUE,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    input_boundary_closed boolean NOT NULL DEFAULT false,
    heartbeat_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CONSTRAINT fk_turn_leases_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_turn_leases_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE
);

CREATE TABLE public.turn_steps (
    id varchar(32) PRIMARY KEY,
    thread_id varchar(32) NOT NULL,
    turn_id varchar(32) NOT NULL REFERENCES public.thread_turns(id) ON DELETE CASCADE,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    settings_revision bigint NOT NULL CHECK (settings_revision > 0),
    step_index integer NOT NULL CHECK (step_index >= 0),
    kind varchar(32) NOT NULL,
    status varchar(20) NOT NULL,
    summary text,
    metadata jsonb,
    input_tokens integer,
    output_tokens integer,
    total_tokens integer,
    created_at timestamptz NOT NULL,
    completed_at timestamptz,
    CONSTRAINT ux_turn_steps_turn_attempt_step UNIQUE (turn_id, attempt_epoch, step_index),
    CONSTRAINT fk_turn_steps_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_turn_steps_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_turn_steps_settings
        FOREIGN KEY (thread_id, settings_revision)
        REFERENCES public.thread_settings(thread_id, revision)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT turn_steps_token_usage_check CHECK (
        (input_tokens IS NULL OR input_tokens >= 0)
        AND (output_tokens IS NULL OR output_tokens >= 0)
        AND (total_tokens IS NULL OR total_tokens >= 0)
    )
);

CREATE INDEX ix_turn_steps_turn_id ON public.turn_steps (turn_id);

CREATE TABLE public.tool_effects (
    id varchar(64) NOT NULL,
    turn_id varchar(32) NOT NULL REFERENCES public.thread_turns(id) ON DELETE CASCADE,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    item_id varchar(32),
    step_index integer,
    tool_name varchar(80) NOT NULL,
    status varchar(20) NOT NULL,
    input_digest varchar(64) NOT NULL,
    input_json jsonb,
    output_json jsonb,
    error text,
    duration_ms integer,
    created_at timestamptz NOT NULL,
    completed_at timestamptz,
    PRIMARY KEY (turn_id, id),
    CONSTRAINT fk_tool_effects_item
        FOREIGN KEY (item_id)
        REFERENCES public.thread_items(id) ON DELETE SET NULL
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT fk_tool_effects_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_tool_effects_step
        FOREIGN KEY (turn_id, attempt_epoch, step_index)
        REFERENCES public.turn_steps(turn_id, attempt_epoch, step_index),
    CONSTRAINT tool_effects_step_check CHECK (step_index IS NULL OR step_index >= 0),
    CONSTRAINT tool_effects_duration_check CHECK (duration_ms IS NULL OR duration_ms >= 0)
);

CREATE INDEX ix_tool_effects_turn_id ON public.tool_effects (turn_id);
CREATE INDEX ix_tool_effects_tool_name ON public.tool_effects (tool_name);

-- Sandbox execution lifecycle -----------------------------------------------

CREATE TABLE public.turn_sandbox_executions (
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    workspace_generation bigint NOT NULL CHECK (workspace_generation > 0),
    thread_id varchar(32) NOT NULL REFERENCES public.threads(id) ON DELETE CASCADE,
    state varchar(20) NOT NULL,
    sandbox_id varchar(128),
    expires_at timestamptz,
    last_error text,
    terminal_outcome varchar(32),
    finalization_summary jsonb,
    finalized_at timestamptz,
    released_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (turn_id, attempt_epoch),
    CONSTRAINT fk_turn_sandbox_executions_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_turn_sandbox_executions_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT turn_sandbox_executions_state_check CHECK (
        state IN ('restoring', 'active', 'finalizing', 'releasing', 'released')
    ),
    CONSTRAINT turn_sandbox_executions_resource_check CHECK (
        (state = 'restoring' AND sandbox_id IS NULL AND expires_at IS NULL)
        OR state IN ('active', 'finalizing', 'releasing', 'released')
    ),
    CONSTRAINT turn_sandbox_executions_terminal_outcome_check CHECK (
        terminal_outcome IS NULL
        OR terminal_outcome IN ('retained', 'destroyed', 'resource_missing', 'superseded')
    ),
    CONSTRAINT turn_sandbox_executions_terminal_state_check CHECK (
        (state = 'released' AND terminal_outcome IS NOT NULL AND released_at IS NOT NULL)
        OR (state <> 'released' AND terminal_outcome IS NULL AND released_at IS NULL)
    ),
    CONSTRAINT turn_sandbox_executions_finalization_summary_check CHECK (
        finalization_summary IS NULL OR jsonb_typeof(finalization_summary) = 'object'
    )
);

CREATE INDEX ix_turn_sandbox_executions_releasing
    ON public.turn_sandbox_executions (state, updated_at);

CREATE TABLE public.workspace_effects (
    id varchar(64) NOT NULL,
    thread_id varchar(32) NOT NULL,
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    producer varchar(32) NOT NULL,
    tool_call_id varchar(128),
    operation varchar(12) NOT NULL,
    file_id varchar(32) NOT NULL,
    workspace_path varchar(1024) NOT NULL,
    base_revision_id uuid,
    result_revision_id uuid,
    base_path_generation bigint,
    result_path_generation bigint,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (turn_id, id),
    CONSTRAINT fk_workspace_effects_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_workspace_effects_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_workspace_effects_file
        FOREIGN KEY (thread_id, file_id)
        REFERENCES public.thread_files(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT workspace_effects_producer_check CHECK (
        producer IN ('artifact-tool', 'workspace-finalizer')
    ),
    CONSTRAINT workspace_effects_operation_check CHECK (
        operation IN ('create', 'update', 'delete')
    ),
    CONSTRAINT workspace_effects_revision_shape_check CHECK (
        (operation = 'create' AND base_revision_id IS NULL AND result_revision_id IS NOT NULL)
        OR (operation = 'update' AND base_revision_id IS NOT NULL AND result_revision_id IS NOT NULL)
        OR (operation = 'delete' AND base_revision_id IS NOT NULL AND result_revision_id IS NULL)
    ),
    CONSTRAINT workspace_effects_generation_shape_check CHECK (
        (operation = 'create' AND base_path_generation IS NULL AND result_path_generation > 0)
        OR (
            operation = 'update'
            AND base_path_generation > 0
            AND result_path_generation = base_path_generation
        )
        OR (
            operation = 'delete'
            AND base_path_generation > 0
            AND result_path_generation = base_path_generation + 1
        )
    )
);

CREATE INDEX ix_workspace_effects_attempt
    ON public.workspace_effects (turn_id, attempt_epoch, created_at);
CREATE INDEX ix_workspace_effects_file
    ON public.workspace_effects (thread_id, file_id, created_at);

CREATE TABLE public.artifact_occurrences (
    id varchar(32) PRIMARY KEY,
    thread_id varchar(32) NOT NULL,
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch > 0),
    tool_call_id varchar(128) NOT NULL,
    artifact_index integer NOT NULL CHECK (artifact_index >= 0),
    workspace_effect_id varchar(64) NOT NULL,
    file_id varchar(32) NOT NULL,
    asset_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    sha256 varchar(64) NOT NULL,
    workspace_path varchar(1024) NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT ux_artifact_occurrences_publication
        UNIQUE (turn_id, attempt_epoch, tool_call_id, artifact_index),
    CONSTRAINT fk_artifact_occurrences_turn
        FOREIGN KEY (thread_id, turn_id)
        REFERENCES public.thread_turns(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_artifact_occurrences_attempt
        FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_attempts(turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_artifact_occurrences_file
        FOREIGN KEY (thread_id, file_id)
        REFERENCES public.thread_files(thread_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_artifact_occurrences_workspace_effect
        FOREIGN KEY (turn_id, workspace_effect_id)
        REFERENCES public.workspace_effects(turn_id, id),
    CONSTRAINT artifact_occurrences_sha256_check CHECK (sha256 ~ '^[a-f0-9]{64}$')
);

CREATE INDEX ix_artifact_occurrences_file_revision
    ON public.artifact_occurrences (thread_id, file_id, revision_id);
CREATE INDEX ix_artifact_occurrences_attempt
    ON public.artifact_occurrences (turn_id, attempt_epoch, artifact_index);

CREATE TABLE public.sandbox_workspace_checkout (
    turn_id varchar(32) NOT NULL,
    attempt_epoch bigint NOT NULL,
    workspace_path text NOT NULL,
    file_id varchar(32) NOT NULL,
    path_generation bigint NOT NULL,
    etag text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    PRIMARY KEY (turn_id, attempt_epoch, workspace_path),
    FOREIGN KEY (turn_id, attempt_epoch)
        REFERENCES public.turn_sandbox_executions (turn_id, attempt_epoch) ON DELETE CASCADE
);

-- Cross-service reconciliation ----------------------------------------------

CREATE TABLE public.asset_claim_intents (
    owner_type varchar(64) NOT NULL,
    owner_id varchar(128) NOT NULL,
    slot varchar(128) NOT NULL,
    asset_id uuid NOT NULL,
    revision_id uuid,
    kind varchar(20) NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    desired_state varchar(20) NOT NULL,
    delivered_at timestamptz,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz NOT NULL,
    lease_until timestamptz,
    state_version bigint NOT NULL DEFAULT 1 CHECK (state_version > 0),
    last_error text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (owner_type, owner_id, slot),
    CONSTRAINT asset_claim_intents_kind_check CHECK (kind IN ('strong', 'snapshot', 'lease', 'weak')),
    CONSTRAINT asset_claim_intents_state_check CHECK (desired_state IN ('active', 'released'))
);

CREATE INDEX ix_asset_claim_intents_due
    ON public.asset_claim_intents (delivered_at, next_attempt_at, lease_until);

CREATE TABLE public.thread_artifact_cleanup_outbox (
    thread_id varchar(32) PRIMARY KEY,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL,
    claimed_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL
);

CREATE INDEX ix_thread_artifact_cleanup_outbox_available
    ON public.thread_artifact_cleanup_outbox (available_at, created_at);

-- Detached durable tasks -----------------------------------------------------

-- Blocking Runtime tools may use durable tasks internally. Task identity is
-- scoped only by the authenticated workload caller and its stable tool call.
CREATE TABLE public.tasks (
    id varchar(32) PRIMARY KEY,
    type varchar(64) NOT NULL,
    status varchar(20) NOT NULL,
    owner_service varchar(40) NOT NULL,
    owner_ref varchar(80) NOT NULL,
    workflow_run_id varchar(64),
    cleanup_pending boolean NOT NULL DEFAULT false,
    payload jsonb NOT NULL,
    result jsonb,
    progress jsonb,
    error text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    finished_at timestamptz,
    CONSTRAINT ux_tasks_owner UNIQUE (owner_service, owner_ref)
);

CREATE INDEX ix_tasks_workflow_run_id ON public.tasks (workflow_run_id);
CREATE INDEX ix_tasks_pending_cleanup ON public.tasks (cleanup_pending) WHERE cleanup_pending = true;
