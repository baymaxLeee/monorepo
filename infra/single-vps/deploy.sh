#!/usr/bin/env bash
# Deploy / update the single-VPS stack from a local checkout.
#
# Secrets model (docs/ADR/0031): the VPS assembles its own compose `.env`, so
# this script ships NO plaintext secrets. It only:
#   - passes IMAGE_REGISTRY / IMAGE_TAG / PUBLIC_PORT / PUBLIC_GATEWAY_URL through the environment
#   - rsyncs the ops files (compose + render-env.sh + the SOPS-encrypted
#     secrets.sops.env) to the VPS
#   - runs render-env.sh on the VPS (generates internal secrets, decrypts the
#     operator secrets with the VPS-local age key) then `docker compose up`
#
# Usage:
#   IMAGE_REGISTRY=ghcr.io/<owner>/<repo> ./infra/single-vps/deploy.sh <user>@<host>
#   IMAGE_REGISTRY=ghcr.io/acme/monorepo  ./infra/single-vps/deploy.sh root@1.2.3.4
#
# Prereqs:
#   - VPS bootstrapped (bootstrap.sh: installs docker + sops/age + age key)
#   - infra/single-vps/secrets.sops.env exists and is committed (see .example)
#   - SSH key auth to the VPS
#   - images for IMAGE_TAG built and pushed
#
# Env:
#   IMAGE_REGISTRY  (required)     registry path images were pushed to
#   IMAGE_TAG       (default main) which tag to deploy
#   DB_INIT_IMAGE_TAG (default IMAGE_TAG) migration image; retain newer tag for compatible app rollback
#   PUBLIC_PORT     (default 8080) host port nginx binds
#   PUBLIC_GATEWAY_URL (default http://<remote-host>:<public-port>) browser-reachable gateway origin
#   DEPLOY_DIR      (default /opt/monorepo) remote path
#   RESET_DATA      (default false) destroy all Compose volumes before startup
#   RESET_APPLICATION_DATA (default false) recreate non-core app data while
#                    preserving Admin and IAM data

set -euo pipefail

if [ $# -lt 1 ]; then
    echo "Usage: IMAGE_REGISTRY=... $0 <user>@<host>" >&2
    echo "Example: IMAGE_REGISTRY=ghcr.io/acme/monorepo $0 root@1.2.3.4" >&2
    exit 1
fi

REMOTE="$1"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/monorepo}"
HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE_REGISTRY="${IMAGE_REGISTRY:?set IMAGE_REGISTRY, e.g. ghcr.io/owner/repo}"
IMAGE_TAG="${IMAGE_TAG:-main}"
DB_INIT_IMAGE_TAG="${DB_INIT_IMAGE_TAG:-$IMAGE_TAG}"
PUBLIC_PORT="${PUBLIC_PORT:-8080}"
REMOTE_HOST="${REMOTE#*@}"
PUBLIC_GATEWAY_URL="${PUBLIC_GATEWAY_URL:-http://${REMOTE_HOST}:${PUBLIC_PORT}}"
RESET_DATA="${RESET_DATA:-false}"
RESET_APPLICATION_DATA="${RESET_APPLICATION_DATA:-false}"

for reset_flag in RESET_DATA RESET_APPLICATION_DATA; do
    reset_value="${!reset_flag}"
    if [ "${reset_value}" != "true" ] && [ "${reset_value}" != "false" ]; then
        echo "✗ ${reset_flag} must be true or false" >&2
        exit 1
    fi
done

if [ "${RESET_DATA}" = "true" ] && [ "${RESET_APPLICATION_DATA}" = "true" ]; then
    echo "✗ RESET_DATA and RESET_APPLICATION_DATA are mutually exclusive" >&2
    exit 1
fi

case "${PUBLIC_GATEWAY_URL}" in
    http://* | https://*) ;;
    *)
        echo "✗ PUBLIC_GATEWAY_URL must be an absolute http(s) URL: ${PUBLIC_GATEWAY_URL}" >&2
        exit 1
        ;;
esac

if [ ! -f "${HERE}/secrets.sops.env" ]; then
    echo "✗ ${HERE}/secrets.sops.env missing." >&2
    echo "  Create it once with sops (see secrets.sops.env.example), then commit it." >&2
    exit 1
fi

echo "→ syncing infra/single-vps → ${REMOTE}:${DEPLOY_DIR}"
ssh "${REMOTE}" "mkdir -p ${DEPLOY_DIR}"
ssh "${REMOTE}" "for f in otel-collector.yaml clickhouse-low-memory.xml clickhouse-users.xml; do [ ! -d \"${DEPLOY_DIR}/\$f\" ] || rm -rf \"${DEPLOY_DIR}/\$f\"; done"

# Ship only the small ops files. All service code (nginx.conf, postgres-init.sh)
# is baked into the images. The VPS-local age.key and generated .env.secrets are
# NOT in the source dir, so --exclude='*' protects them from --delete.
rsync -avz --delete \
    --include='docker-compose.prod.yml' \
    --include='render-env.sh' \
    --include='prune-images.sh' \
    --include='reset-application-data.sh' \
    --include='feedback-analytics.sql' \
    --include='clickhouse-feedback-user.xml' \
    --include='otel-collector.yaml' \
    --include='clickhouse-low-memory.xml' \
    --include='clickhouse-users.xml' \
    --include='secrets.sops.env' \
    --include='README.md' \
    --exclude='*' \
    "${HERE}/" "${REMOTE}:${DEPLOY_DIR}/"

echo "→ rendering .env on remote (generate internal secrets + decrypt operator secrets)"
ssh "${REMOTE}" "cd ${DEPLOY_DIR} && IMAGE_REGISTRY='${IMAGE_REGISTRY}' IMAGE_TAG='${IMAGE_TAG}' DB_INIT_IMAGE_TAG='${DB_INIT_IMAGE_TAG}' PUBLIC_PORT='${PUBLIC_PORT}' PUBLIC_GATEWAY_URL='${PUBLIC_GATEWAY_URL}' bash render-env.sh"

# Compose validates every required interpolation as the final source of truth.
echo "→ validating compose config on remote"
ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env config --quiet"

if [ "$RESET_DATA" = "true" ]; then
    echo "→ RESET_DATA=true: destroying all remote service data volumes"
    ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env down -v --remove-orphans"
fi

if [ "${RESET_APPLICATION_DATA}" = "true" ]; then
    echo "→ RESET_APPLICATION_DATA=true: recreating non-core data; preserving Admin and IAM"
    ssh "${REMOTE}" "cd ${DEPLOY_DIR} && bash reset-application-data.sh"
fi

echo "→ pulling latest images on remote"
ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env pull"

ssh "${REMOTE}" "docker pull '${IMAGE_REGISTRY}/sandbox-runtime:${IMAGE_TAG}'"
ssh "${REMOTE}" "docker info --format '{{json .Runtimes}}' | grep -q runsc"

echo "→ initializing feedback analytics (non-blocking for core Chat availability)"
if ! ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env run --rm feedback-analytics-init"; then
    echo "⚠ feedback analytics initialization failed; Chat will start and retain its PostgreSQL outbox for retry" >&2
    echo "  Inspect: ssh ${REMOTE} 'cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env run --rm feedback-analytics-init'" >&2
fi

echo "→ starting/restarting services"
if ! ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env up -d --remove-orphans"; then
    echo "✗ compose startup failed; collecting one-shot container logs" >&2
    ssh "${REMOTE}" "cd ${DEPLOY_DIR} && docker compose -f docker-compose.prod.yml --env-file .env logs --tail=80 db-init workflow-db-init iam-bootstrap admin-plugin-seed feedback-analytics-init" || true
    exit 1
fi

echo "→ waiting for http://${REMOTE_HOST}:${PUBLIC_PORT}/healthz to return 200"
deadline=$((SECONDS + 120))
while [ ${SECONDS} -lt ${deadline} ]; do
    if curl -fsS --max-time 3 "http://${REMOTE_HOST}:${PUBLIC_PORT}/healthz" >/dev/null 2>&1; then
        echo "→ pruning images not used by the current deployment"
        ssh "${REMOTE}" "cd ${DEPLOY_DIR} && bash prune-images.sh '${IMAGE_REGISTRY}/sandbox-runtime:${IMAGE_TAG}'"
        echo ""
        echo "─────────────────────────────────────────────────────────"
        echo "✓ deploy ok"
        echo ""
        echo "  Open in browser:"
        echo "    http://${REMOTE_HOST}:${PUBLIC_PORT}"
        echo ""
        echo "  Login: super-admin account/password are in secrets.sops.env"
        echo "         (edit with: sops infra/single-vps/secrets.sops.env)"
        echo ""
        echo "  Inspect:  ssh ${REMOTE} 'cd ${DEPLOY_DIR} && docker compose ps'"
        echo "  Logs:     ssh ${REMOTE} 'cd ${DEPLOY_DIR} && docker compose logs -f gateway'"
        echo "─────────────────────────────────────────────────────────"
        exit 0
    fi
    sleep 3
done

echo "" >&2
echo "✗ /healthz didn't return 200 within 120s." >&2
echo "  Debug on the remote: ssh ${REMOTE}" >&2
echo "    cd ${DEPLOY_DIR}" >&2
echo "    docker compose -f docker-compose.prod.yml ps" >&2
echo "    docker compose -f docker-compose.prod.yml logs --tail=80" >&2
exit 1
