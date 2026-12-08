CREATE TABLE model_providers (
    id varchar(32) PRIMARY KEY,
    user_id varchar(26) NOT NULL,
    workspace_id varchar(26) NOT NULL,
    tenant_id varchar(26) NOT NULL,
    source varchar(16) NOT NULL DEFAULT 'operator' CHECK (source IN ('operator', 'system_seed')),
    model varchar(128) NOT NULL,
    provider_kind varchar(16) NOT NULL CHECK (provider_kind IN ('chat', 'image', 'video', 'embedding')),
    responses_dialect varchar(32),
    base_url varchar(255) NOT NULL,
    api_key_enc text NOT NULL,
    pricing_json text,
    context_window integer,
    max_output_tokens integer,
    supports_image_input boolean NOT NULL DEFAULT false,
    is_default boolean NOT NULL DEFAULT false,
    is_enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK (responses_dialect IS NULL OR responses_dialect = 'ark_responses'),
    CHECK ((provider_kind = 'chat' AND responses_dialect IS NOT NULL) OR (provider_kind <> 'chat' AND responses_dialect IS NULL)),
    CHECK (NOT is_default OR (provider_kind = 'chat' AND is_enabled)),
    CHECK ((provider_kind = 'chat' AND context_window > 0 AND max_output_tokens > 0 AND max_output_tokens < context_window)
        OR (provider_kind <> 'chat' AND context_window IS NULL AND max_output_tokens IS NULL))
);

CREATE UNIQUE INDEX model_providers_one_default_per_workspace
    ON model_providers (tenant_id, workspace_id) WHERE is_default;
CREATE INDEX model_providers_workspace_idx ON model_providers (tenant_id, workspace_id, updated_at DESC);

CREATE TABLE quota_policies (
    id uuid PRIMARY KEY,
    subject_type text NOT NULL CHECK (subject_type = 'user'),
    subject_id text NOT NULL,
    resource_type text NOT NULL CHECK (resource_type = 'llm_tokens'),
    product_key text,
    limit_tokens bigint NOT NULL CHECK (limit_tokens >= 0),
    period_type text NOT NULL CHECK (period_type = 'calendar_month'),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (subject_type, subject_id, resource_type, product_key)
);

CREATE UNIQUE INDEX quota_policies_platform_user_unique
    ON quota_policies (subject_type, subject_id, resource_type)
    WHERE product_key IS NULL;

CREATE TABLE quota_windows (
    id uuid PRIMARY KEY,
    subject_type text NOT NULL CHECK (subject_type = 'user'),
    subject_id text NOT NULL,
    resource_type text NOT NULL CHECK (resource_type = 'llm_tokens'),
    product_key text,
    period_start timestamptz NOT NULL,
    period_end timestamptz NOT NULL,
    used_tokens bigint NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
    reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX quota_windows_platform_user_period_unique
    ON quota_windows (subject_type, subject_id, resource_type, period_start)
    WHERE product_key IS NULL;

CREATE TABLE llm_attempts (
    id uuid PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE,
    operation_id text NOT NULL,
    caller_attempt_id text NOT NULL,
    user_id text NOT NULL,
    tenant_id text,
    workspace_id text,
    product_key text,
    provider_id varchar(32) NOT NULL REFERENCES model_providers(id) ON DELETE RESTRICT,
    model text NOT NULL,
    call_kind text NOT NULL,
    quota_window_id uuid NOT NULL REFERENCES quota_windows(id) ON DELETE RESTRICT,
    estimated_tokens bigint NOT NULL CHECK (estimated_tokens > 0),
    input_tokens bigint,
    output_tokens bigint,
    cache_read_tokens bigint,
    charged_tokens bigint,
    usage_exact boolean,
    status text NOT NULL CHECK (status IN ('reserved', 'captured', 'settled', 'released')),
    created_at timestamptz NOT NULL CHECK (created_at <> timestamptz '0001-01-01 UTC'),
    last_active_at timestamptz NOT NULL,
    captured_at timestamptz,
    settled_at timestamptz,
    released_at timestamptz
);

CREATE INDEX llm_attempts_user_created_idx ON llm_attempts (user_id, created_at DESC);
CREATE INDEX llm_attempts_operation_idx ON llm_attempts (operation_id);
CREATE INDEX llm_attempts_open_activity_idx ON llm_attempts (last_active_at)
    WHERE status IN ('reserved', 'captured');
