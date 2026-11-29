CREATE TABLE message_feedback (
    conversation_id varchar(32) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id varchar(32) NOT NULL,
    user_id varchar(128) NOT NULL,
    rating text NOT NULL CHECK (rating IN ('up', 'down')),
    turn_id varchar(32),
    provider_id varchar(32),
    model varchar(120),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, message_id, user_id)
);
