-- name: GetUserQuotaPolicy :one
SELECT * FROM quota_policies
WHERE subject_type = 'user' AND subject_id IN (sqlc.arg(user_id), '*')
  AND resource_type = 'llm_tokens' AND product_key IS NULL
ORDER BY CASE WHEN subject_id = sqlc.arg(user_id) THEN 0 ELSE 1 END
LIMIT 1;

-- name: UpsertUserQuotaPolicy :one
INSERT INTO quota_policies (id, subject_type, subject_id, resource_type, product_key, limit_tokens, period_type, created_at, updated_at)
VALUES ($1, 'user', $2, 'llm_tokens', NULL, $3, 'calendar_month', $4, $4)
ON CONFLICT (subject_type, subject_id, resource_type) WHERE product_key IS NULL
DO UPDATE SET limit_tokens = EXCLUDED.limit_tokens, updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: EnsureQuotaWindow :one
INSERT INTO quota_windows (id, subject_type, subject_id, resource_type, product_key, period_start, period_end, created_at, updated_at)
VALUES ($1, 'user', $2, 'llm_tokens', NULL, $3, $4, $5, $5)
ON CONFLICT (subject_type, subject_id, resource_type, period_start) WHERE product_key IS NULL
DO UPDATE SET updated_at = quota_windows.updated_at
RETURNING *;

-- name: LockQuotaWindow :one
SELECT * FROM quota_windows WHERE id = $1 FOR UPDATE;

-- name: AddReservedTokens :execrows
UPDATE quota_windows SET reserved_tokens = reserved_tokens + $2, updated_at = $3
WHERE id = $1 AND used_tokens + reserved_tokens + $2 <= $4;

-- name: ReleaseReservedTokens :execrows
UPDATE quota_windows SET reserved_tokens = reserved_tokens - $2, updated_at = $3
WHERE id = $1 AND reserved_tokens >= $2;

-- name: SettleQuotaWindow :execrows
UPDATE quota_windows
SET reserved_tokens = reserved_tokens - $2, used_tokens = used_tokens + $3, updated_at = $4
WHERE id = $1 AND reserved_tokens >= $2;

-- name: GetQuotaBalance :one
SELECT p.limit_tokens, w.used_tokens, w.reserved_tokens, w.period_start, w.period_end
FROM quota_policies p
JOIN quota_windows w ON w.subject_type = 'user' AND w.subject_id = sqlc.arg(user_id)
  AND w.resource_type = 'llm_tokens' AND w.product_key IS NULL
WHERE p.subject_type = 'user' AND p.subject_id IN (sqlc.arg(user_id), '*')
  AND p.resource_type = 'llm_tokens' AND p.product_key IS NULL
  AND w.period_start = sqlc.arg(period_start)
ORDER BY CASE WHEN p.subject_id = sqlc.arg(user_id) THEN 0 ELSE 1 END
LIMIT 1;

-- name: InsertDefaultQuotaPolicy :execrows
INSERT INTO quota_policies (id, subject_type, subject_id, resource_type, product_key, limit_tokens, period_type, created_at, updated_at)
VALUES ($1, 'user', '*', 'llm_tokens', NULL, $2, 'calendar_month', $3, $3)
ON CONFLICT (subject_type, subject_id, resource_type) WHERE product_key IS NULL DO NOTHING;
