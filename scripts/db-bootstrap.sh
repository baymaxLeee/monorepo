#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SERVICES_DIR="$ROOT/apps/backend/services"

PG_CONTAINER="${POSTGRES_CONTAINER:-monorepo-postgres}"
echo "→ Waiting for postgres..."
until docker exec "$PG_CONTAINER" pg_isready -U workflow --quiet 2>/dev/null; do
  sleep 1
done

RUNTIME_DIR="$SERVICES_DIR/runtime"
if [ -f "$RUNTIME_DIR/.env.worker" ]; then
  echo "→ Setting up workflow-postgres schema..."
  (cd "$RUNTIME_DIR" && pnpm exec node --env-file=.env.worker node_modules/@workflow/world-postgres/bin/setup.js)
else
  echo "⚠ $RUNTIME_DIR/.env.worker missing; skipping workflow-postgres schema setup (run just install)" >&2
fi

found=false
for service_dir in "$SERVICES_DIR"/*; do
  [ -d "$service_dir" ] && [ ! -L "$service_dir" ] || continue
  compgen -G "$service_dir/migrations/v*/*.up.sql" >/dev/null || continue
  found=true
  service="${service_dir##*/}"
  echo "→ preparing database for service: $service"
  db="${service//-/_}"
  DATABASE_NAME="$db" DATABASE_USER="$db" DATABASE_PASSWORD="$db" \
    "$ROOT/scripts/db-migrate.sh" "$service_dir"
done
if [ "$found" = false ]; then
  echo "⚠ no service SQL migrations found under $SERVICES_DIR/*/migrations/v*/*.up.sql" >&2
  exit 1
fi

ADMIN_SEED="$SERVICES_DIR/admin/seed/apps.sql"
ADMIN_PASSWORD="${ADMIN_POSTGRES_PASSWORD:-admin}"

echo "→ Seeding Admin app registry..."
docker exec -i -e PGPASSWORD="$ADMIN_PASSWORD" "$PG_CONTAINER" \
  psql -v ON_ERROR_STOP=1 -U admin -d admin < "$ADMIN_SEED"
echo "✓ Admin app registry ready"

echo "→ Bootstrapping Admin plugins..."
(
  cd "$SERVICES_DIR/admin"
  PGHOST="${POSTGRES_HOST:-localhost}" PGPORT="${POSTGRES_PORT:-5432}" \
    PGUSER=admin PGDATABASE=admin PGPASSWORD="$ADMIN_PASSWORD" \
    KNOWLEDGE_SERVICE_URL="${KNOWLEDGE_SERVICE_URL:-http://localhost:8010}" \
    CANVAS_SERVICE_URL="${CANVAS_SERVICE_URL:-http://localhost:8012}" go run ./cmd/seed
)

echo "→ Bootstrapping AI Gateway model providers..."
(
  cd "$SERVICES_DIR/ai-gateway"
  PGHOST="${POSTGRES_HOST:-localhost}" PGPORT="${POSTGRES_PORT:-5432}" \
    PGUSER=ai_gateway PGDATABASE=ai_gateway PGPASSWORD="${AI_GATEWAY_POSTGRES_PASSWORD:-ai_gateway}" \
    go run ./cmd/seed
)

IAM_DIR="$SERVICES_DIR/iam"

echo "→ Bootstrapping iam identity (super-admin + guest-workspace)..."
cd "$IAM_DIR"
POSTGRES_USER=iam POSTGRES_PASSWORD=iam IAM_POSTGRES_DATABASE=iam go run ./cmd/seed
echo "✓ iam identity ready"
