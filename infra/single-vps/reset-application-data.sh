#!/usr/bin/env bash
# Destroy every Compose-owned datastore and schema.
# The next deploy recreates them from migrations and reviewed seeds.

set -euo pipefail

COMPOSE=(docker compose -f docker-compose.prod.yml --env-file .env)

if [ ! -f .env ]; then
    echo "✗ .env missing; run render-env.sh first" >&2
    exit 1
fi

echo "→ destroying every Single-VPS Compose container, datastore and schema"
"${COMPOSE[@]}" down -v --remove-orphans
echo "✓ all Single-VPS data volumes removed; deploy will rebuild migrations and seeds"
