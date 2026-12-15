-- name: CreateLogin :exec
INSERT INTO login_sessions (id, user_id, created_at) VALUES ($1, $2, $3);

-- name: LoginActive :one
SELECT EXISTS (SELECT 1 FROM login_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL);

-- name: CreateRefreshToken :exec
INSERT INTO refresh_tokens (
    id, login_id, client, token_hash, user_agent, ip_address, expires_at, created_at, active_workspace_id
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);

-- name: LockToken :one
SELECT t.id, t.login_id, t.client, t.active_workspace_id, t.replaced_by_token_id, s.user_id
FROM refresh_tokens t JOIN login_sessions s ON s.id=t.login_id
WHERE t.token_hash=$1 AND (t.revoked_at IS NULL OR t.replaced_by_token_id IS NOT NULL) AND t.expires_at>clock_timestamp() AND s.revoked_at IS NULL
FOR UPDATE OF s,t;

-- name: ReplaceToken :exec
UPDATE refresh_tokens SET replaced_by_token_id=$2,last_used_at=now(),revoked_at=now() WHERE id=$1;

-- name: CreateNativeGrant :exec
INSERT INTO native_grants (code_hash, login_id, workspace_id, expires_at) VALUES ($1, $2, $3, $4);

-- name: DeleteExpiredGrants :exec
DELETE FROM native_grants WHERE expires_at<=now();

-- name: LockNativeGrant :one
SELECT g.login_id, g.workspace_id, s.user_id
FROM native_grants g JOIN login_sessions s ON s.id=g.login_id
WHERE g.code_hash=$1 AND g.expires_at>clock_timestamp() AND s.revoked_at IS NULL
FOR UPDATE OF s,g;

-- name: ConsumeNativeGrant :exec
DELETE FROM native_grants WHERE code_hash=$1;

-- A refresh may already have rotated the credential while logout was in flight.
-- name: RevokeLogin :exec
UPDATE login_sessions SET revoked_at=now()
WHERE id=(SELECT login_id FROM refresh_tokens WHERE token_hash=$1 AND expires_at>now()) AND revoked_at IS NULL;

-- name: RevokeUserLogins :exec
UPDATE login_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL;
