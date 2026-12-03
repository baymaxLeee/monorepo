#!/usr/bin/env bash
# Recreate every local application datastore from migrations and reviewed seeds.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STORAGE_DATA_DIR="$ROOT/apps/backend/services/storage/data"

cd "$ROOT"

node apps/frontend/apps/desktop/scripts/reset-dev-data.mjs

echo "→ destroying every local Compose datastore and schema"
docker compose --profile observability --profile sandbox down -v --remove-orphans

if [ -e "$STORAGE_DATA_DIR" ]; then
  echo "→ deleting local Storage bind-mount bytes: $STORAGE_DATA_DIR"
  find "$STORAGE_DATA_DIR" -mindepth 1 -delete
fi

echo "→ starting fresh local data services"
docker compose --profile observability up -d postgres redis clickhouse
"$ROOT/scripts/wait-for-postgres.sh"
echo "→ initializing fresh ClickHouse feedback analytics"
docker compose --profile observability run --rm feedback-analytics-init

echo "→ applying fresh application schemas"
"$ROOT/scripts/workflow-postgres-bootstrap.sh"
"$ROOT/scripts/db-bootstrap.sh"

echo "✓ local data volumes and schemas rebuilt from migrations and seeds"
