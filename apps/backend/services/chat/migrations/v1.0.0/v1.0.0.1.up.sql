-- The trusted Canvas selection already contains the project and canvas IDs.
-- Keep previous conversations and forks in history without making them defaults.
ALTER TABLE conversations ADD COLUMN canvas_primary boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT conversations_canvas_primary_check CHECK (
        NOT canvas_primary OR (operation = 'create' AND plugin_bindings_source = 'trusted-canvas-host')
    );

-- Binding a session sets both timestamps together. Subsequent activity or a
-- manual title updates only updated_at, unlike a new, never-used conversation.
WITH chosen AS (
    SELECT DISTINCT ON (tenant_id, workspace_id, user_id, plugin_selections_json) id
    FROM conversations
    WHERE plugin_bindings_source = 'trusted-canvas-host' AND operation = 'create'
        AND state <> 'deleting'
    ORDER BY tenant_id, workspace_id, user_id, plugin_selections_json,
        (state = 'ready') DESC, (updated_at > next_attempt_at) DESC, updated_at DESC, id DESC
)
UPDATE conversations SET canvas_primary = true FROM chosen WHERE conversations.id = chosen.id;

CREATE UNIQUE INDEX ux_conversations_canvas_primary
    ON conversations (tenant_id, workspace_id, user_id, plugin_selections_json)
    WHERE canvas_primary;
