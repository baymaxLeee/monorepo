-- name: GetAttemptByIdempotencyKey :one
SELECT * FROM llm_attempts WHERE idempotency_key = $1;

-- name: InsertAttempt :one
INSERT INTO llm_attempts (
  id, idempotency_key, operation_id, caller_attempt_id, user_id, tenant_id, workspace_id,
  product_key, provider_id, model, call_kind, quota_window_id, estimated_tokens, status, created_at
  , last_active_at
) VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),NULLIF($7,''),NULLIF($8,''),$9,$10,$11,$12,$13,'reserved',$14,$14)
RETURNING *;

-- name: CaptureAttempt :execrows
UPDATE llm_attempts SET status = 'captured', captured_at = $2, last_active_at = $2
WHERE id = $1 AND status = 'reserved';

-- name: TouchCapturedAttempt :execrows
UPDATE llm_attempts SET last_active_at = $2
WHERE id = $1 AND status = 'captured';

-- name: LockAttempt :one
SELECT * FROM llm_attempts WHERE id = $1 FOR UPDATE;

-- name: ListStaleOpenAttempts :many
SELECT * FROM llm_attempts
WHERE status IN ('reserved', 'captured') AND last_active_at < sqlc.arg(cutoff)
ORDER BY quota_window_id, last_active_at, id
LIMIT sqlc.arg(batch_size)
FOR UPDATE SKIP LOCKED;

-- name: SettleAttempt :execrows
UPDATE llm_attempts SET status = 'settled', input_tokens = $2, output_tokens = $3,
  cache_read_tokens = $4, charged_tokens = $5, usage_exact = $6, settled_at = $7
WHERE id = $1 AND status IN ('reserved', 'captured');

-- name: ReleaseAttempt :execrows
UPDATE llm_attempts SET status = 'released', released_at = $2
WHERE id = $1 AND status = 'reserved';
