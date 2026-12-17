-- name: LookupAssistant :one
SELECT c.id AS canvas_id, c.project_id, c.tenant_id, c.workspace_id,
       a.session_id, a.creation
FROM canvases c JOIN projects p ON c.project_id = p.id AND p.deleted_at = 0
LEFT JOIN canvas_assistant_sessions a ON c.id = a.canvas_id
WHERE c.deleted_at = 0 AND c.id = $1 AND c.project_id = $2 AND c.tenant_id = $3 AND c.workspace_id = $4;

-- name: AssistantOwner :one
SELECT c.id AS canvas_id, c.project_id, c.tenant_id, c.workspace_id,
       a.session_id
FROM canvas_assistant_sessions a JOIN canvases c ON c.id = a.canvas_id AND c.deleted_at = 0
JOIN projects p ON c.project_id = p.id AND p.deleted_at = 0
WHERE a.session_id = $1 AND a.creation IS NULL;

-- name: ReserveAssistant :exec
INSERT INTO canvas_assistant_sessions(canvas_id, session_id, created_by, creation)
SELECT id, 'cv' || left(replace(gen_random_uuid()::text, '-', ''), 30), sqlc.arg(created_by)::varchar, sqlc.arg(creation)::jsonb
FROM canvases WHERE id = sqlc.arg(canvas_id) AND deleted_at = 0
ON CONFLICT (canvas_id) DO NOTHING;

-- name: ClaimAssistantCreation :one
UPDATE canvas_assistant_sessions
SET creation = jsonb_set(creation, '{initialization}', jsonb_build_object(
    'token', gen_random_uuid(), 'expires', clock_timestamp() + make_interval(secs => sqlc.arg(seconds)::double precision)
))
WHERE session_id = sqlc.arg(session_id) AND creation IS NOT NULL
  AND (NOT creation ? 'initialization' OR (creation #>> '{initialization,expires}')::timestamptz <= clock_timestamp())
RETURNING (creation #>> '{initialization,token}')::text AS token;

-- name: SettleAssistantCreation :execrows
UPDATE canvas_assistant_sessions
SET creation = CASE WHEN sqlc.arg(confirmed)::boolean THEN NULL ELSE creation - 'initialization' END
WHERE session_id = sqlc.arg(session_id) AND creation #>> '{initialization,token}' = sqlc.arg(token)::text;
