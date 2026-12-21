-- name: RecallMemory :many
SELECT slot, CASE WHEN slot='personal' THEN content ELSE '' END::text AS personal FROM memory_documents
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3
ORDER BY updated_at DESC, slot;

-- name: ListMemoryDocuments :many
SELECT slot, version::text AS version, content FROM memory_documents
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3
ORDER BY slot;

-- name: ReadMemoryDocument :one
SELECT version::text AS version, content FROM memory_documents
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3 AND slot = $4;

-- name: CreateMemoryDocument :one
INSERT INTO memory_documents (tenant_id, workspace_id, user_id, slot, content)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (tenant_id, workspace_id, user_id, slot) DO NOTHING
RETURNING version::text AS version;

-- name: ReplaceMemoryDocument :one
UPDATE memory_documents SET content = $5, version = gen_random_uuid(), updated_at = now()
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3 AND slot = $4 AND version::text = sqlc.arg(expected_version)::text
RETURNING version::text AS version;

-- name: ClearMemoryTopic :one
DELETE FROM memory_documents
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3 AND slot = $4 AND version::text = sqlc.arg(expected_version)::text
RETURNING version::text AS version;

-- name: DeleteMemoryDocument :execrows
DELETE FROM memory_documents
WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3 AND version::text = sqlc.arg(expected_version)::text;
