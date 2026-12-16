CREATE TABLE canvas_assistant_sessions (
    canvas_id character(36) PRIMARY KEY REFERENCES canvases(id) ON DELETE CASCADE,
    session_id varchar(32) NOT NULL UNIQUE,
    created_by varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    creation jsonb,
    CONSTRAINT canvas_session_identity CHECK (session_id ~ '^cv[0-9a-f]{30}$')
);
