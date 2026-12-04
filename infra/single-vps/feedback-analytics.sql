CREATE DATABASE IF NOT EXISTS chat_analytics;

CREATE TABLE IF NOT EXISTS chat_analytics.feedback_events (
    version UInt64,
    feedback_id String,
    mode LowCardinality(String),
    tenant_id String,
    workspace_id String,
    session_id String,
    message_id String,
    turn_id Nullable(String),
    provider_id Nullable(String),
    model Nullable(String),
    rating LowCardinality(String),
    changed_at_ms Int64
) ENGINE = ReplacingMergeTree(version)
ORDER BY (tenant_id, workspace_id, feedback_id);

ALTER TABLE chat_analytics.feedback_events RENAME COLUMN IF EXISTS thread_id TO session_id;

CREATE OR REPLACE VIEW chat_analytics.message_feedback AS
SELECT * FROM chat_analytics.feedback_events FINAL WHERE rating != 'clear';
