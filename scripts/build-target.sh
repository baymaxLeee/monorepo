#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -z "$TARGET" ]; then
  just build-frontend
  just build-backend
  pnpm --filter @comer-ai/cli --filter desktop build
  exit 0
fi

case "$TARGET" in
  frontend) just build-frontend ;;
  backend) just build-backend ;;
  cli|desktop) pnpm --dir "apps/$TARGET" build ;;
  *)
    if [ -d "apps/frontend/apps/$TARGET" ] && [ -d "apps/backend/services/$TARGET" ]; then
      (cd apps/frontend && just build "$TARGET")
      (cd apps/backend && just build "$TARGET")
    elif [ -d "apps/frontend/apps/$TARGET" ]; then
      cd apps/frontend && just build "$TARGET"
    elif [ -d "apps/backend/services/$TARGET" ]; then
      cd apps/backend && just build "$TARGET"
    else
      echo "Unknown build target: $TARGET" >&2
      exit 1
    fi
    ;;
esac
