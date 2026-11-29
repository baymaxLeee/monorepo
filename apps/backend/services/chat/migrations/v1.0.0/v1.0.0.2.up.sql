-- Local replies have a native thread ID and no cloud conversation mapping.
ALTER TABLE message_feedback
    ADD COLUMN mode text NOT NULL DEFAULT 'cloud',
    ADD COLUMN thread_id text,
    ADD COLUMN tenant_id varchar(128),
    ADD COLUMN workspace_id varchar(128);
UPDATE message_feedback f SET thread_id = c.id, tenant_id = c.tenant_id, workspace_id = c.workspace_id
FROM conversations c WHERE c.id = f.conversation_id;
ALTER TABLE message_feedback
    DROP CONSTRAINT message_feedback_pkey,
    ALTER COLUMN thread_id SET NOT NULL,
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN workspace_id SET NOT NULL,
    ALTER COLUMN conversation_id DROP NOT NULL,
    ALTER COLUMN message_id TYPE text,
    ADD PRIMARY KEY (tenant_id, workspace_id, user_id, mode, thread_id, message_id),
    ADD CHECK ((mode = 'cloud' AND conversation_id IS NOT NULL AND conversation_id = thread_id)
            OR (mode = 'local' AND conversation_id IS NULL));
