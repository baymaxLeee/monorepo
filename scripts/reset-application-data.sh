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

echo "→ rebuilding complete local infrastructure"
just --justfile "$ROOT/Justfile" up

echo "✓ local data rebuilt and infrastructure ready; run 'just dev'"
