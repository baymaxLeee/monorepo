-- Runtime v1.0.0 fresh-install baseline.
--
-- This release intentionally resets the pre-1.0 Session/Run/Message schema.
-- PostgreSQL stores one append-only Eve-derived Session commit stream. Every
-- semantic table below is a rebuildable projection of that stream. Host-only
-- recovery, sandbox and artifact tables remain operational state.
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

-- Eve-derived Session journal and projections --------------------------------

CREATE TABLE public.sessions (
    id text NOT NULL,
    status text NOT NULL DEFAULT 'new',
    next_commit_position bigint NOT NULL DEFAULT 0,
    current_settings_revision bigint NOT NULL DEFAULT 1,
    selected_turn_id text,
    session_json jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_sessions PRIMARY KEY (id),
    CONSTRAINT ck_sessions_1 CHECK (status IN ('new', 'open', 'ended')),
    CONSTRAINT ck_sessions_2 CHECK (next_commit_position >= 0),
    CONSTRAINT ck_sessions_3 CHECK (current_settings_revision > 0)
);

CREATE TABLE public.session_commits (
    session_id text NOT NULL,
    position bigint NOT NULL,
    commit_id text NOT NULL,
    digest text NOT NULL,
    line_json jsonb NOT NULL,
    committed_at timestamptz NOT NULL,
    CONSTRAINT pk_session_commits PRIMARY KEY (session_id, position),
    CONSTRAINT ux_session_commits_1 UNIQUE (session_id, commit_id),
    CONSTRAINT ck_session_commits_1 CHECK (position >= 0),
    CONSTRAINT ck_session_commits_2 CHECK (length(btrim(digest)) > 0)
);

CREATE TABLE public.session_settings (
    session_id text NOT NULL,
    revision bigint NOT NULL,
    provider_id text NOT NULL,
    model text NOT NULL,
    reasoning_effort text,
    authorization_mode text NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_session_settings PRIMARY KEY (session_id, revision),
    CONSTRAINT ck_session_settings_1 CHECK (revision > 0),
    CONSTRAINT ck_session_settings_2 CHECK (length(btrim(provider_id)) > 0),
    CONSTRAINT ck_session_settings_3 CHECK (length(btrim(model)) > 0),
    CONSTRAINT ck_session_settings_4 CHECK (authorization_mode IN ('ask-for-approval', 'risk-based-approval', 'full-access'))
);

CREATE TABLE public.session_deliveries (
    id text NOT NULL,
    session_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    consumed_position bigint,
    consumed_index bigint,
    closed_position bigint,
    closed_index bigint,
    principal_json jsonb,
    source_json jsonb,
    status text NOT NULL,
    turn_id text,
    parts_json jsonb,
    history_json jsonb,
    request_digest text,
    outcome text,
    reason text,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_deliveries PRIMARY KEY (session_id, id),
    CONSTRAINT ck_session_deliveries_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_deliveries_2 CHECK ((consumed_position IS NULL) = (consumed_index IS NULL)),
    CONSTRAINT ck_session_deliveries_3 CHECK (consumed_position IS NULL OR (consumed_position, consumed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_deliveries_4 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_deliveries_5 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_deliveries_6 CHECK (status IN ('admitted', 'consumed', 'settled')),
    CONSTRAINT ck_session_deliveries_7 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_turns (
    id text NOT NULL,
    session_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    cause_json jsonb NOT NULL,
    follows_turn_id text,
    status text NOT NULL,
    model_run_count bigint NOT NULL DEFAULT 0,
    reply_json jsonb,
    outcome text,
    error_json jsonb,
    ended_by_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_turns PRIMARY KEY (session_id, id),
    CONSTRAINT ck_session_turns_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_turns_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_turns_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_turns_4 CHECK (model_run_count >= 0),
    CONSTRAINT ck_session_turns_5 CHECK (status IN ('running', 'settled')),
    CONSTRAINT ck_session_turns_6 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_model_runs (
    id text NOT NULL,
    session_id text NOT NULL,
    owner_type text NOT NULL,
    owner_id text NOT NULL,
    continuation_json jsonb,
    settings_revision bigint NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    status text NOT NULL,
    ordinal bigint,
    model_id text,
    provider_attempt bigint,
    outcome text,
    finish_reason text,
    generation_id text,
    error_json jsonb,
    usage_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_model_runs PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_model_runs_1 UNIQUE (session_id, owner_type, owner_id, ordinal),
    CONSTRAINT ck_session_model_runs_1 CHECK (owner_type IN ('turn', 'context_change')),
    CONSTRAINT ck_session_model_runs_2 CHECK (settings_revision > 0),
    CONSTRAINT ck_session_model_runs_3 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_model_runs_4 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_model_runs_5 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_model_runs_6 CHECK (status IN ('requested', 'running', 'settled')),
    CONSTRAINT ck_session_model_runs_7 CHECK (ordinal IS NULL OR ordinal >= 0),
    CONSTRAINT ck_session_model_runs_8 CHECK (provider_attempt IS NULL OR provider_attempt >= 0),
    CONSTRAINT ck_session_model_runs_9 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_content_parts (
    id text NOT NULL,
    session_id text NOT NULL,
    model_run_id text,
    turn_id text,
    ordinal bigint,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    kind text NOT NULL,
    phase text NOT NULL,
    value_json jsonb,
    value_ref_json jsonb,
    provider_options_json jsonb,
    interrupted boolean NOT NULL DEFAULT false,
    media_type text,
    fallback_text text,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_content_parts PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_content_parts_1 UNIQUE (session_id, model_run_id, ordinal),
    CONSTRAINT ck_session_content_parts_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_content_parts_2 CHECK (num_nonnulls(model_run_id, turn_id) = 1),
    CONSTRAINT ck_session_content_parts_3 CHECK ((model_run_id IS NULL) = (ordinal IS NULL))
);

CREATE TABLE public.session_calls (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    owner_type text NOT NULL,
    owner_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    ordinal bigint NOT NULL,
    capability_json jsonb NOT NULL,
    input_json jsonb,
    input_ref_json jsonb,
    input_schema_json jsonb,
    input_digest text NOT NULL,
    catalog_revision text NOT NULL,
    execution_owner text NOT NULL,
    provider_options_json jsonb,
    input_error_json jsonb,
    status text NOT NULL,
    cleared_by_json jsonb,
    task_id text,
    outcome text,
    terminal_attempt_id text,
    error_json jsonb,
    reason text,
    cause_json jsonb,
    label text,
    usage_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_calls PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_calls_1 UNIQUE (session_id, owner_type, owner_id, ordinal),
    CONSTRAINT ck_session_calls_1 CHECK (owner_type IN ('model_run', 'call', 'turn')),
    CONSTRAINT ck_session_calls_2 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_calls_3 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_calls_4 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_calls_5 CHECK (ordinal >= 0),
    CONSTRAINT ck_session_calls_6 CHECK (execution_owner IN ('runtime', 'client', 'provider')),
    CONSTRAINT ck_session_calls_7 CHECK (status IN ('requested', 'running', 'settled')),
    CONSTRAINT ck_session_calls_8 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_call_results (
    session_id text NOT NULL,
    call_id text NOT NULL,
    terminal_attempt_id text,
    outcome text NOT NULL,
    output_json jsonb,
    output_ref_json jsonb,
    model_output_json jsonb,
    model_output_ref_json jsonb,
    provider_options_json jsonb,
    error_json jsonb,
    settled_position bigint NOT NULL,
    settled_index bigint NOT NULL,
    settled_at timestamptz NOT NULL,
    CONSTRAINT pk_call_results PRIMARY KEY (session_id, call_id),
    CONSTRAINT ck_session_call_results_1 CHECK (settled_position >= 0 AND settled_index >= 0),
    CONSTRAINT ck_session_call_results_2 CHECK (outcome IN ('completed', 'failed', 'rejected', 'interrupted', 'abandoned'))
);

CREATE TABLE public.session_execution_attempts (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    call_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    ordinal bigint NOT NULL,
    turn_attempt_epoch bigint NOT NULL,
    action_digest text NOT NULL,
    authority_digest text NOT NULL,
    policy_revision text NOT NULL,
    clearance_interaction_id text,
    sandbox_profile text NOT NULL,
    workspace_generation text NOT NULL,
    plan_json jsonb NOT NULL,
    host_capability_digest text NOT NULL,
    status text NOT NULL,
    outcome text,
    output_json jsonb,
    output_ref_json jsonb,
    error_json jsonb,
    violation_json jsonb,
    required_authority_digest text,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_execution_attempts PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_execution_attempts_1 UNIQUE (session_id, call_id, ordinal),
    CONSTRAINT ck_session_execution_attempts_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_execution_attempts_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_execution_attempts_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_execution_attempts_4 CHECK (ordinal > 0),
    CONSTRAINT ck_session_execution_attempts_5 CHECK (turn_attempt_epoch >= 0),
    CONSTRAINT ck_session_execution_attempts_6 CHECK (status IN ('prepared', 'running', 'settled')),
    CONSTRAINT ck_session_execution_attempts_7 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_effects (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    call_id text NOT NULL,
    execution_attempt_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    operation_id text NOT NULL,
    effect_class text NOT NULL,
    input_digest text NOT NULL,
    status text NOT NULL,
    host_execution_id text,
    host_incarnation text,
    host_capability_digest text,
    dispatched_position bigint,
    dispatched_index bigint,
    dispatched_at timestamptz,
    outcome text,
    external_ref text,
    result_json jsonb,
    error_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_effects PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_effects_1 UNIQUE (session_id, operation_id),
    CONSTRAINT ck_session_effects_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_effects_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_effects_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_effects_4 CHECK (effect_class IN ('read', 'write', 'destructive', 'unknown')),
    CONSTRAINT ck_session_effects_5 CHECK (status IN ('claimed', 'dispatched', 'settled')),
    CONSTRAINT ck_session_effects_6 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL)),
    CONSTRAINT ck_session_effects_7 CHECK ((dispatched_position IS NULL) = (dispatched_index IS NULL)),
    CONSTRAINT ck_session_effects_8 CHECK (((status = 'claimed' OR (status = 'settled' AND outcome <> 'completed')) AND host_execution_id IS NULL AND host_incarnation IS NULL AND host_capability_digest IS NULL AND dispatched_position IS NULL AND dispatched_at IS NULL) OR (status <> 'claimed' AND host_execution_id IS NOT NULL AND host_incarnation IS NOT NULL AND host_capability_digest IS NOT NULL AND dispatched_position IS NOT NULL AND dispatched_at IS NOT NULL))
);

CREATE TABLE public.session_interactions (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    subject_type text NOT NULL,
    subject_id text NOT NULL,
    subject_revision bigint NOT NULL,
    request_json jsonb NOT NULL,
    approval_binding_json jsonb,
    approval_plan_json jsonb,
    permission_binding_json jsonb,
    expires_at timestamptz,
    audience_json jsonb,
    status text NOT NULL,
    outcome text,
    reason text,
    cause_json jsonb,
    response_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_interactions PRIMARY KEY (session_id, id),
    CONSTRAINT ck_session_interactions_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_interactions_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_interactions_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_interactions_4 CHECK (subject_type IN ('call', 'turn', 'task', 'response')),
    CONSTRAINT ck_session_interactions_5 CHECK (subject_revision >= 0),
    CONSTRAINT ck_session_interactions_6 CHECK (status IN ('open', 'settled')),
    CONSTRAINT ck_session_interactions_7 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_responses (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    interaction_id text NOT NULL,
    delivery_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    subject_revision bigint NOT NULL,
    idempotency_key text NOT NULL,
    value_digest text NOT NULL,
    value_json jsonb,
    review_decision_json jsonb,
    status text NOT NULL,
    outcome text,
    reason text,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_responses PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_responses_1 UNIQUE (session_id, interaction_id, idempotency_key),
    CONSTRAINT ck_session_responses_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_responses_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_responses_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_responses_4 CHECK (subject_revision >= 0),
    CONSTRAINT ck_session_responses_5 CHECK (status IN ('submitted', 'admitted', 'settled')),
    CONSTRAINT ck_session_responses_6 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_permission_grants (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    source_call_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    scope text NOT NULL,
    authority_json jsonb NOT NULL,
    authority_digest text NOT NULL,
    policy_revision text NOT NULL,
    status text NOT NULL,
    expires_at timestamptz,
    reason text,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_permission_grants PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_permission_grants_1 UNIQUE (session_id, source_call_id),
    CONSTRAINT ck_session_permission_grants_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_permission_grants_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_permission_grants_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_permission_grants_4 CHECK (scope IN ('turn', 'session')),
    CONSTRAINT ck_session_permission_grants_5 CHECK (status IN ('active', 'revoked')),
    CONSTRAINT ck_session_permission_grants_6 CHECK (status <> 'revoked' OR closed_position IS NOT NULL)
);

CREATE TABLE public.session_approval_grants (
    id text NOT NULL,
    session_id text NOT NULL,
    source_interaction_id text NOT NULL,
    source_response_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    cache_key_json jsonb NOT NULL,
    cache_key_digest text NOT NULL,
    policy_revision text NOT NULL,
    status text NOT NULL,
    expires_at timestamptz,
    reason text,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_session_approval_grants PRIMARY KEY (session_id, id),
    CONSTRAINT ck_session_approval_grants_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_approval_grants_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_approval_grants_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_approval_grants_4 CHECK (status IN ('active', 'revoked')),
    CONSTRAINT ck_session_approval_grants_5 CHECK (status <> 'revoked' OR closed_position IS NOT NULL)
);

CREATE TABLE public.session_tasks (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    started_by_call_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    kind text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    outcome text,
    reason text,
    error_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_tasks PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_tasks_1 UNIQUE (session_id, started_by_call_id),
    CONSTRAINT ck_session_tasks_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_tasks_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_tasks_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_tasks_4 CHECK (status IN ('running', 'idle', 'ended')),
    CONSTRAINT ck_session_tasks_5 CHECK (status <> 'ended' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_child_sessions (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    owner_type text NOT NULL,
    owner_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    name text NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_child_sessions PRIMARY KEY (session_id, id),
    CONSTRAINT ux_session_child_sessions_1 UNIQUE (session_id, owner_type, owner_id),
    CONSTRAINT ck_session_child_sessions_1 CHECK (owner_type IN ('call', 'task')),
    CONSTRAINT ck_session_child_sessions_2 CHECK (introduced_position >= 0 AND introduced_index >= 0)
);

CREATE TABLE public.session_child_deliveries (
    session_id text NOT NULL,
    child_session_id text NOT NULL,
    child_delivery_id text NOT NULL,
    call_id text NOT NULL,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_child_deliveries PRIMARY KEY (session_id, child_session_id, child_delivery_id),
    CONSTRAINT ck_session_child_deliveries_1 CHECK (introduced_position >= 0 AND introduced_index >= 0)
);

CREATE TABLE public.session_context_changes (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_id text,
    introduced_position bigint NOT NULL,
    introduced_index bigint NOT NULL,
    closed_position bigint,
    closed_index bigint,
    kind text NOT NULL,
    cause_json jsonb,
    trigger_json jsonb,
    status text NOT NULL,
    outcome text,
    selects_turn_id text,
    selects_none boolean NOT NULL DEFAULT false,
    error_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_context_changes PRIMARY KEY (session_id, id),
    CONSTRAINT ck_session_context_changes_1 CHECK (introduced_position >= 0 AND introduced_index >= 0),
    CONSTRAINT ck_session_context_changes_2 CHECK ((closed_position IS NULL) = (closed_index IS NULL)),
    CONSTRAINT ck_session_context_changes_3 CHECK (closed_position IS NULL OR (closed_position, closed_index) >= (introduced_position, introduced_index)),
    CONSTRAINT ck_session_context_changes_4 CHECK (status IN ('running', 'settled')),
    CONSTRAINT ck_session_context_changes_5 CHECK (NOT (selects_none AND selects_turn_id IS NOT NULL)),
    CONSTRAINT ck_session_context_changes_6 CHECK (status <> 'settled' OR (closed_position IS NOT NULL AND outcome IS NOT NULL))
);

CREATE TABLE public.session_host_operations (
    session_id text NOT NULL,
    operation_id text NOT NULL,
    input_digest text NOT NULL,
    host_execution_id text NOT NULL,
    host_incarnation text NOT NULL,
    host_capability_digest text NOT NULL,
    state text NOT NULL,
    output_json jsonb,
    model_output_json jsonb,
    error_json jsonb,
    dispatched_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_session_host_operations PRIMARY KEY (session_id, operation_id),
    CONSTRAINT ck_session_host_operations_state CHECK (state IN ('running', 'completed', 'failed', 'cancelled')),
    CONSTRAINT ck_session_host_operations_terminal CHECK (state = 'running' OR ended_at IS NOT NULL)
);

CREATE TABLE public.session_turn_attempts (
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL,
    operation text NOT NULL,
    owner_token text NOT NULL,
    history_revision bigint NOT NULL,
    settings_revision bigint NOT NULL,
    next_settings_revision bigint NOT NULL,
    workspace_generation text NOT NULL,
    recovery_snapshot_json jsonb,
    status text NOT NULL,
    error_json jsonb,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    CONSTRAINT pk_turn_attempts PRIMARY KEY (session_id, turn_id, attempt_epoch),
    CONSTRAINT ux_session_turn_attempts_1 UNIQUE (session_id, owner_token),
    CONSTRAINT ck_session_turn_attempts_1 CHECK (attempt_epoch >= 0),
    CONSTRAINT ck_session_turn_attempts_2 CHECK (history_revision >= 0),
    CONSTRAINT ck_session_turn_attempts_3 CHECK (settings_revision > 0),
    CONSTRAINT ck_session_turn_attempts_4 CHECK (next_settings_revision > 0),
    CONSTRAINT ck_session_turn_attempts_5 CHECK (status IN ('preparing', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'interrupted'))
);

CREATE TABLE public.session_turn_recovery_boundaries (
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL,
    boundary_ordinal bigint NOT NULL,
    model_run_id text,
    commit_position bigint NOT NULL,
    settings_revision bigint NOT NULL,
    history_revision bigint NOT NULL,
    history_digest text NOT NULL,
    instruction_digest text NOT NULL,
    tool_catalog_digest text NOT NULL,
    workspace_digest text NOT NULL,
    compactor_version text NOT NULL,
    remote_binding_json jsonb,
    snapshot_json jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_turn_recovery_boundaries PRIMARY KEY (session_id, turn_id, attempt_epoch, boundary_ordinal),
    CONSTRAINT ck_session_turn_recovery_boundaries_1 CHECK (attempt_epoch >= 0),
    CONSTRAINT ck_session_turn_recovery_boundaries_2 CHECK (boundary_ordinal >= -1),
    CONSTRAINT ck_session_turn_recovery_boundaries_3 CHECK (commit_position >= 0),
    CONSTRAINT ck_session_turn_recovery_boundaries_4 CHECK (settings_revision > 0),
    CONSTRAINT ck_session_turn_recovery_boundaries_5 CHECK (history_revision >= 0)
);

CREATE TABLE public.session_context_checkpoints (
    session_id text NOT NULL,
    revision bigint NOT NULL,
    context_change_id text NOT NULL,
    covered_turn_id text,
    source_history_revision bigint NOT NULL,
    source_history_digest text NOT NULL,
    instruction_digest text NOT NULL,
    tool_catalog_digest text NOT NULL,
    workspace_digest text NOT NULL,
    compactor_version text NOT NULL,
    remote_binding_json jsonb,
    state_json jsonb NOT NULL,
    estimated_tokens bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_context_checkpoints PRIMARY KEY (session_id, revision),
    CONSTRAINT ck_session_context_checkpoints_1 CHECK (revision > 0),
    CONSTRAINT ck_session_context_checkpoints_2 CHECK (source_history_revision >= 0),
    CONSTRAINT ck_session_context_checkpoints_3 CHECK (estimated_tokens >= 0)
);

CREATE TABLE public.session_turn_plugin_snapshots (
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL,
    catalog_revision text NOT NULL,
    snapshot_json jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT pk_turn_plugin_snapshots PRIMARY KEY (session_id, turn_id, attempt_epoch),
    CONSTRAINT ck_session_turn_plugin_snapshots_1 CHECK (attempt_epoch >= 0),
    CONSTRAINT ck_session_turn_plugin_snapshots_2 CHECK (length(btrim(catalog_revision)) > 0)
);

ALTER TABLE public.sessions
    ADD CONSTRAINT fk_sessions_1
    FOREIGN KEY (id, current_settings_revision)
    REFERENCES public.session_settings (session_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.sessions
    ADD CONSTRAINT fk_sessions_2
    FOREIGN KEY (id, selected_turn_id)
    REFERENCES public.session_turns (session_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_commits
    ADD CONSTRAINT fk_session_commits_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_settings
    ADD CONSTRAINT fk_session_settings_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_deliveries
    ADD CONSTRAINT fk_session_deliveries_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_deliveries
    ADD CONSTRAINT fk_session_deliveries_2
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_deliveries
    ADD CONSTRAINT fk_session_deliveries_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_deliveries
    ADD CONSTRAINT fk_session_deliveries_consumed_position_commit
    FOREIGN KEY (session_id, consumed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_deliveries
    ADD CONSTRAINT fk_session_deliveries_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_turns
    ADD CONSTRAINT fk_session_turns_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_turns
    ADD CONSTRAINT fk_session_turns_2
    FOREIGN KEY (session_id, follows_turn_id)
    REFERENCES public.session_turns (session_id, id);

ALTER TABLE public.session_turns
    ADD CONSTRAINT fk_session_turns_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_turns
    ADD CONSTRAINT fk_session_turns_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_model_runs
    ADD CONSTRAINT fk_session_model_runs_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_model_runs
    ADD CONSTRAINT fk_session_model_runs_2
    FOREIGN KEY (session_id, settings_revision)
    REFERENCES public.session_settings (session_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_model_runs
    ADD CONSTRAINT fk_session_model_runs_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_model_runs
    ADD CONSTRAINT fk_session_model_runs_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_content_parts
    ADD CONSTRAINT fk_session_content_parts_1
    FOREIGN KEY (session_id, model_run_id)
    REFERENCES public.session_model_runs (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_content_parts
    ADD CONSTRAINT fk_session_content_parts_2
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_content_parts
    ADD CONSTRAINT fk_session_content_parts_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_calls
    ADD CONSTRAINT fk_session_calls_1
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_calls
    ADD CONSTRAINT fk_session_calls_2
    FOREIGN KEY (session_id, terminal_attempt_id)
    REFERENCES public.session_execution_attempts (session_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_calls
    ADD CONSTRAINT fk_session_calls_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_calls
    ADD CONSTRAINT fk_session_calls_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_call_results
    ADD CONSTRAINT fk_session_call_results_1
    FOREIGN KEY (session_id, call_id)
    REFERENCES public.session_calls (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_call_results
    ADD CONSTRAINT fk_session_call_results_2
    FOREIGN KEY (session_id, terminal_attempt_id)
    REFERENCES public.session_execution_attempts (session_id, id);

ALTER TABLE public.session_call_results
    ADD CONSTRAINT fk_session_call_results_settled_position_commit
    FOREIGN KEY (session_id, settled_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_execution_attempts
    ADD CONSTRAINT fk_session_execution_attempts_1
    FOREIGN KEY (session_id, call_id)
    REFERENCES public.session_calls (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_execution_attempts
    ADD CONSTRAINT fk_session_execution_attempts_2
    FOREIGN KEY (session_id, clearance_interaction_id)
    REFERENCES public.session_interactions (session_id, id);

ALTER TABLE public.session_execution_attempts
    ADD CONSTRAINT fk_session_execution_attempts_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_execution_attempts
    ADD CONSTRAINT fk_session_execution_attempts_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_effects
    ADD CONSTRAINT fk_session_effects_1
    FOREIGN KEY (session_id, call_id)
    REFERENCES public.session_calls (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_effects
    ADD CONSTRAINT fk_session_effects_2
    FOREIGN KEY (session_id, execution_attempt_id)
    REFERENCES public.session_execution_attempts (session_id, id);

ALTER TABLE public.session_effects
    ADD CONSTRAINT fk_session_effects_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_effects
    ADD CONSTRAINT fk_session_effects_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_effects
    ADD CONSTRAINT fk_session_effects_dispatched_position_commit
    FOREIGN KEY (session_id, dispatched_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_host_operations
    ADD CONSTRAINT fk_session_host_operations_session
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id)
    ON DELETE CASCADE;

ALTER TABLE public.session_interactions
    ADD CONSTRAINT fk_session_interactions_1
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_interactions
    ADD CONSTRAINT fk_session_interactions_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_interactions
    ADD CONSTRAINT fk_session_interactions_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_responses
    ADD CONSTRAINT fk_session_responses_1
    FOREIGN KEY (session_id, interaction_id)
    REFERENCES public.session_interactions (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_responses
    ADD CONSTRAINT fk_session_responses_2
    FOREIGN KEY (session_id, delivery_id)
    REFERENCES public.session_deliveries (session_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_responses
    ADD CONSTRAINT fk_session_responses_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_responses
    ADD CONSTRAINT fk_session_responses_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_permission_grants
    ADD CONSTRAINT fk_session_permission_grants_1
    FOREIGN KEY (session_id, source_call_id)
    REFERENCES public.session_calls (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_permission_grants
    ADD CONSTRAINT fk_session_permission_grants_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_permission_grants
    ADD CONSTRAINT fk_session_permission_grants_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_session
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_interaction
    FOREIGN KEY (session_id, source_interaction_id)
    REFERENCES public.session_interactions (session_id, id);

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_response
    FOREIGN KEY (session_id, source_response_id)
    REFERENCES public.session_responses (session_id, id);

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_tasks
    ADD CONSTRAINT fk_session_tasks_1
    FOREIGN KEY (session_id, started_by_call_id)
    REFERENCES public.session_calls (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_tasks
    ADD CONSTRAINT fk_session_tasks_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_tasks
    ADD CONSTRAINT fk_session_tasks_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_child_sessions
    ADD CONSTRAINT fk_session_child_sessions_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_child_sessions
    ADD CONSTRAINT fk_session_child_sessions_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_child_deliveries
    ADD CONSTRAINT fk_session_child_deliveries_1
    FOREIGN KEY (session_id, child_session_id)
    REFERENCES public.session_child_sessions (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_child_deliveries
    ADD CONSTRAINT fk_session_child_deliveries_2
    FOREIGN KEY (session_id, call_id)
    REFERENCES public.session_calls (session_id, id);

ALTER TABLE public.session_child_deliveries
    ADD CONSTRAINT fk_session_child_deliveries_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_context_changes
    ADD CONSTRAINT fk_session_context_changes_1
    FOREIGN KEY (session_id)
    REFERENCES public.sessions (id) ON DELETE CASCADE;

ALTER TABLE public.session_context_changes
    ADD CONSTRAINT fk_session_context_changes_2
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id);

ALTER TABLE public.session_context_changes
    ADD CONSTRAINT fk_session_context_changes_3
    FOREIGN KEY (session_id, selects_turn_id)
    REFERENCES public.session_turns (session_id, id);

ALTER TABLE public.session_context_changes
    ADD CONSTRAINT fk_session_context_changes_introduced_position_commit
    FOREIGN KEY (session_id, introduced_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_context_changes
    ADD CONSTRAINT fk_session_context_changes_closed_position_commit
    FOREIGN KEY (session_id, closed_position)
    REFERENCES public.session_commits (session_id, position)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_turn_attempts
    ADD CONSTRAINT fk_session_turn_attempts_1
    FOREIGN KEY (session_id, turn_id)
    REFERENCES public.session_turns (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_turn_attempts
    ADD CONSTRAINT fk_session_turn_attempts_2
    FOREIGN KEY (session_id, settings_revision)
    REFERENCES public.session_settings (session_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_turn_attempts
    ADD CONSTRAINT fk_session_turn_attempts_3
    FOREIGN KEY (session_id, next_settings_revision)
    REFERENCES public.session_settings (session_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_turn_recovery_boundaries
    ADD CONSTRAINT fk_session_turn_recovery_boundaries_1
    FOREIGN KEY (session_id, turn_id, attempt_epoch)
    REFERENCES public.session_turn_attempts (session_id, turn_id, attempt_epoch) ON DELETE CASCADE;

ALTER TABLE public.session_turn_recovery_boundaries
    ADD CONSTRAINT fk_session_turn_recovery_boundaries_2
    FOREIGN KEY (session_id, model_run_id)
    REFERENCES public.session_model_runs (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_turn_recovery_boundaries
    ADD CONSTRAINT fk_session_turn_recovery_boundaries_3
    FOREIGN KEY (session_id, commit_position)
    REFERENCES public.session_commits (session_id, position) ON DELETE CASCADE;

ALTER TABLE public.session_context_checkpoints
    ADD CONSTRAINT fk_session_context_checkpoints_1
    FOREIGN KEY (session_id, context_change_id)
    REFERENCES public.session_context_changes (session_id, id) ON DELETE CASCADE;

ALTER TABLE public.session_context_checkpoints
    ADD CONSTRAINT fk_session_context_checkpoints_2
    FOREIGN KEY (session_id, covered_turn_id)
    REFERENCES public.session_turns (session_id, id);

ALTER TABLE public.session_turn_plugin_snapshots
    ADD CONSTRAINT fk_session_turn_plugin_snapshots_1
    FOREIGN KEY (session_id, turn_id, attempt_epoch)
    REFERENCES public.session_turn_attempts (session_id, turn_id, attempt_epoch) ON DELETE CASCADE;

CREATE INDEX ix_sessions_updated ON public.sessions (updated_at);
CREATE INDEX ix_session_settings_latest ON public.session_settings (session_id, revision DESC);
CREATE UNIQUE INDEX ux_session_turns_one_active ON public.session_turns (session_id) WHERE status = 'running';
CREATE UNIQUE INDEX ux_session_execution_attempts_one_active ON public.session_execution_attempts (session_id, call_id) WHERE status IN ('prepared', 'running');
CREATE UNIQUE INDEX ux_session_interactions_one_open_subject ON public.session_interactions (session_id, subject_type, subject_id) WHERE status = 'open';
CREATE UNIQUE INDEX ux_session_context_changes_one_active ON public.session_context_changes (session_id) WHERE status = 'running';
CREATE INDEX ix_session_turn_attempts_turn_started ON public.session_turn_attempts (session_id, turn_id, started_at);
CREATE INDEX ix_session_turn_recovery_boundaries_session ON public.session_turn_recovery_boundaries (session_id, created_at);

-- Runtime host operational state --------------------------------------------

CREATE TABLE public.tasks (
    id varchar(32) NOT NULL,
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
    created_at timestamp(6) with time zone NOT NULL,
    updated_at timestamp(6) with time zone NOT NULL,
    finished_at timestamp(6) with time zone,
    CONSTRAINT tasks_pkey PRIMARY KEY (id),
    CONSTRAINT tasks_status_check CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
);

CREATE UNIQUE INDEX ux_tasks_owner ON public.tasks (owner_service, owner_ref);
CREATE INDEX ix_tasks_workflow_run_id ON public.tasks (workflow_run_id);

CREATE TABLE public.session_files (
    id varchar(32) PRIMARY KEY,
    session_id text NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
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
    CONSTRAINT ux_session_files_session_id UNIQUE (session_id, id),
    CONSTRAINT session_files_sha256_check CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    CONSTRAINT session_files_workspace_state_check CHECK (workspace_state IN ('live', 'deleted')),
    CONSTRAINT session_files_last_writer_type_check CHECK (last_writer_type IN ('unknown', 'user', 'agent')),
    CONSTRAINT session_files_workspace_path_check CHECK (
        workspace_path LIKE '/workspace/%'
        AND workspace_path !~ E'[\\x00-\\x1f]'
        AND workspace_path !~ '(^|/)\\.{1,2}(/|$)'
    ),
    CONSTRAINT ux_session_files_idempotency
        UNIQUE (session_id, idempotency_key)
);

CREATE INDEX ix_session_files_thread ON public.session_files (session_id, created_at);
CREATE INDEX ix_session_files_asset_revision ON public.session_files (asset_id, revision_id);
CREATE UNIQUE INDEX ux_session_files_live_workspace_path
    ON public.session_files (session_id, workspace_path)
    WHERE workspace_state = 'live';

CREATE TABLE public.session_file_save_operations (
    session_id text NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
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
    PRIMARY KEY (session_id, operation_id),
    CONSTRAINT fk_session_file_save_operations_file
        FOREIGN KEY (session_id, file_id)
        REFERENCES public.session_files(session_id, id) ON DELETE CASCADE,
    CONSTRAINT session_file_save_operations_sha256_check CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
    CONSTRAINT session_file_save_operations_type_check CHECK (operation_type = 'update'),
    CONSTRAINT session_file_save_operations_writer_check CHECK (writer_type IN ('user', 'agent')),
    CONSTRAINT session_file_save_operations_status_check CHECK (status IN ('pending', 'succeeded', 'conflict')),
    CONSTRAINT session_file_save_operations_generation_check CHECK (
        expected_path_generation IS NULL OR expected_path_generation > 0
    )
);

CREATE INDEX ix_session_file_save_operations_file
    ON public.session_file_save_operations (file_id, created_at);
CREATE INDEX ix_session_file_save_operations_pending
    ON public.session_file_save_operations (status, lease_until)
    WHERE status = 'pending';

CREATE TABLE public.session_turn_leases (
    session_id text PRIMARY KEY REFERENCES public.sessions(id) ON DELETE CASCADE,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch >= 0),
    input_boundary_closed boolean NOT NULL DEFAULT false,
    heartbeat_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CONSTRAINT fk_session_turn_leases_turn
        FOREIGN KEY (session_id, turn_id)
        REFERENCES public.session_turns(session_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_session_turn_leases_attempt
        FOREIGN KEY (session_id, turn_id, attempt_epoch)
        REFERENCES public.session_turn_attempts(session_id, turn_id, attempt_epoch) ON DELETE CASCADE
);

-- Sandbox execution lifecycle -----------------------------------------------

CREATE TABLE public.session_turn_sandbox_executions (
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch >= 0),
    workspace_generation bigint NOT NULL CHECK (workspace_generation > 0),
    session_id text NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
    state varchar(20) NOT NULL,
    environment jsonb,
    sandbox_id varchar(128),
    expires_at timestamptz,
    last_error text,
    terminal_outcome varchar(32),
    finalization_summary jsonb,
    finalized_at timestamptz,
    released_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (session_id, turn_id, attempt_epoch),
    CONSTRAINT fk_session_turn_sandbox_executions_turn
        FOREIGN KEY (session_id, turn_id)
        REFERENCES public.session_turns(session_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_session_turn_sandbox_executions_attempt
        FOREIGN KEY (session_id, turn_id, attempt_epoch)
        REFERENCES public.session_turn_attempts(session_id, turn_id, attempt_epoch) ON DELETE CASCADE,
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

CREATE INDEX ix_session_turn_sandbox_executions_releasing
    ON public.session_turn_sandbox_executions (state, updated_at);

CREATE TABLE public.session_workspace_effects (
    id varchar(64) NOT NULL,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch >= 0),
    producer varchar(32) NOT NULL,
    call_id varchar(128),
    operation varchar(12) NOT NULL,
    file_id varchar(32) NOT NULL,
    workspace_path varchar(1024) NOT NULL,
    base_revision_id uuid,
    result_revision_id uuid,
    base_path_generation bigint,
    result_path_generation bigint,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (session_id, turn_id, id),
    CONSTRAINT fk_session_workspace_effects_turn
        FOREIGN KEY (session_id, turn_id)
        REFERENCES public.session_turns(session_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_session_workspace_effects_attempt
        FOREIGN KEY (session_id, turn_id, attempt_epoch)
        REFERENCES public.session_turn_attempts(session_id, turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_session_workspace_effects_file
        FOREIGN KEY (session_id, file_id)
        REFERENCES public.session_files(session_id, id) ON DELETE CASCADE,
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

CREATE INDEX ix_session_workspace_effects_attempt
    ON public.session_workspace_effects (turn_id, attempt_epoch, created_at);
CREATE INDEX ix_session_workspace_effects_file
    ON public.session_workspace_effects (session_id, file_id, created_at);

CREATE TABLE public.session_artifact_occurrences (
    id varchar(32) PRIMARY KEY,
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL CHECK (attempt_epoch >= 0),
    call_id varchar(128) NOT NULL,
    artifact_index integer NOT NULL CHECK (artifact_index >= 0),
    file_id varchar(32) NOT NULL,
    asset_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    sha256 varchar(64) NOT NULL,
    workspace_path varchar(1024) NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT ux_session_artifact_occurrences_publication
        UNIQUE (turn_id, attempt_epoch, call_id, artifact_index),
    CONSTRAINT fk_session_artifact_occurrences_turn
        FOREIGN KEY (session_id, turn_id)
        REFERENCES public.session_turns(session_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_session_artifact_occurrences_attempt
        FOREIGN KEY (session_id, turn_id, attempt_epoch)
        REFERENCES public.session_turn_attempts(session_id, turn_id, attempt_epoch) ON DELETE CASCADE,
    CONSTRAINT fk_session_artifact_occurrences_file
        FOREIGN KEY (session_id, file_id)
        REFERENCES public.session_files(session_id, id) ON DELETE CASCADE,
    CONSTRAINT artifact_occurrences_sha256_check CHECK (sha256 ~ '^[a-f0-9]{64}$')
);

CREATE INDEX ix_session_artifact_occurrences_file_revision
    ON public.session_artifact_occurrences (session_id, file_id, revision_id);
CREATE INDEX ix_session_artifact_occurrences_attempt
    ON public.session_artifact_occurrences (turn_id, attempt_epoch, artifact_index);

CREATE TABLE public.session_sandbox_workspace_checkout (
    session_id text NOT NULL,
    turn_id text NOT NULL,
    attempt_epoch bigint NOT NULL,
    workspace_path text NOT NULL,
    file_id varchar(32) NOT NULL,
    path_generation bigint NOT NULL,
    etag text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    PRIMARY KEY (session_id, turn_id, attempt_epoch, workspace_path),
    FOREIGN KEY (session_id, turn_id, attempt_epoch)
        REFERENCES public.session_turn_sandbox_executions (session_id, turn_id, attempt_epoch) ON DELETE CASCADE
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

CREATE TABLE public.session_artifact_cleanup_outbox (
    session_id text PRIMARY KEY,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL,
    claimed_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL
);

CREATE INDEX ix_session_artifact_cleanup_outbox_available
    ON public.session_artifact_cleanup_outbox (available_at, created_at);
