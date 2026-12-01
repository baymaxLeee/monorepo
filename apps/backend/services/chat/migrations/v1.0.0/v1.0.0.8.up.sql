DROP INDEX ix_conversations_scope_updated;
CREATE INDEX ix_conversations_scope_updated
    ON conversations (tenant_id, workspace_id, user_id, updated_at DESC, id DESC)
    WHERE state = 'ready';
