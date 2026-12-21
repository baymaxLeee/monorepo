-- Retire the old independent records without copying them into future prompts.
ALTER TABLE user_memories RENAME TO retired_user_memories;

CREATE TABLE memory_documents (
    tenant_id varchar(128) NOT NULL,
    workspace_id varchar(128) NOT NULL,
    user_id varchar(128) NOT NULL,
    slot text NOT NULL CHECK (octet_length(slot) BETWEEN 1 AND 128),
    version uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    content text NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 65536),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, workspace_id, user_id, slot)
);
