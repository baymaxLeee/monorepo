#!/usr/bin/env bash
# Public reset dispatcher. Destructive lifecycle logic stays in each environment owner.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-}"
REMOTE_OVERRIDE="${2:-}"

usage() {
    cat >&2 <<'EOF'
Usage:
  just reset dev
  just reset vps [user@host]

Environment overrides for VPS reset:
  VPS_REMOTE      SSH destination (default: ubuntu@124.222.245.5)
  VPS_DEPLOY_DIR  Remote deployment directory (default: /opt/monorepo)
EOF
}

case "$TARGET" in
    dev)
        if [ -n "$REMOTE_OVERRIDE" ]; then
            echo "✗ dev reset does not accept a remote" >&2
            usage
            exit 2
        fi
        exec "$ROOT/scripts/reset-application-data.sh"
        ;;
    vps)
        REMOTE="${REMOTE_OVERRIDE:-${VPS_REMOTE:-ubuntu@124.222.245.5}}"
        DEPLOY_DIR="${VPS_DEPLOY_DIR:-/opt/monorepo}"

        if [[ ! "$REMOTE" =~ ^[a-zA-Z0-9._@:-]+$ ]]; then
            echo "✗ unsafe VPS remote: $REMOTE" >&2
            exit 2
        fi
        if [[ ! "$DEPLOY_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] || [ "$DEPLOY_DIR" = "/" ]; then
            echo "✗ unsafe VPS deployment directory: $DEPLOY_DIR" >&2
            exit 2
        fi

        echo "→ validating reset target ${REMOTE}:${DEPLOY_DIR}"
        ssh "$REMOTE" "test -f '$DEPLOY_DIR/.env' && test -f '$DEPLOY_DIR/docker-compose.prod.yml'"

        echo "→ syncing the canonical Single-VPS reset owner"
        rsync -az "$ROOT/infra/single-vps/reset-application-data.sh" "$REMOTE:$DEPLOY_DIR/reset-application-data.sh"

        echo "→ destroying every Single-VPS datastore and schema"
        ssh "$REMOTE" "cd '$DEPLOY_DIR' && bash reset-application-data.sh"
        ;;
    *)
        usage
        exit 2
        ;;
esac
