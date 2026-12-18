set positional-arguments
set shell := ["bash", "-cu"]

# Default: list commands
default:
    @just --list

# ─── Lifecycle ──────────────────────────────────────────────
# Start full local infra, including the observability stack.
up:
    @just up-sandbox
    docker compose --profile observability --profile sandbox up -d --remove-orphans
    @./scripts/db-bootstrap.sh
    @echo "OK Infra up - Redis :6379, Postgres :5432, ClickHouse :8123, OTLP :4318"

up-core:
    @just up-sandbox
    docker compose --profile sandbox up -d --remove-orphans
    @./scripts/db-bootstrap.sh
    @echo "OK Core infra up - Redis :6379, Postgres :5432 (workflow + service DBs + knowledge vectors)"

# Prepare local execution images and the isolated network proxy.
up-sandbox:
    @just build-sandbox-runtime
    docker compose --profile sandbox up -d --build sandbox-proxy

# Destroy and rebuild local data, or leave the canonical VPS empty for deploy.
reset target remote="":
    @./scripts/reset.sh "$1" "$2"

# Apply pending migrations without resetting data. Empty target means latest.
migrate-up service target="":
    @db="{{ service }}"; \
    DATABASE_NAME="${DATABASE_NAME:-$db}" DATABASE_USER="${DATABASE_USER:-$db}" DATABASE_PASSWORD="${DATABASE_PASSWORD:-$db}" \
    bash scripts/db-migrate.sh "apps/backend/services/{{ service }}" "{{ target }}"

# Explicit schema downgrade; refuses missing or unsafe reverse migrations.
migrate-down service target:
    @db="{{ service }}"; \
    DATABASE_NAME="${DATABASE_NAME:-$db}" DATABASE_USER="${DATABASE_USER:-$db}" DATABASE_PASSWORD="${DATABASE_PASSWORD:-$db}" \
    bash scripts/db-migrate.sh "apps/backend/services/{{ service }}" "{{ target }}" down

# Generate a version manifest explicitly; never updates database history.
migrate-checksums service version:
    @bash scripts/db-checksums.sh write "{{ service }}" "{{ version }}"

migrate-check:
    @bash scripts/db-checksums.sh check

# Integration tests create and remove their own disposable PostgreSQL container.
test-db-migrations:
    @python3 scripts/tests/test-db-migrate.py

down:
    docker compose --profile observability --profile sandbox down

# Install all deps (mise, pnpm, uv, go). Does not start Docker.
install:
    @./scripts/install-deps.sh

# ─── Dev ────────────────────────────────────────────────────
# Prereq: `just up` first. Run `just dev-urls` for the complete service and MFE URL list.
dev:
    @just dev-preflight
    @./scripts/dev-orchestrator.sh

dev-preflight:
    @./scripts/dev-preflight.sh

dev-shell:
    @just dev-preflight
    @node scripts/dev-stack.mjs

dev-urls:
    @echo "  ai-gateway: http://localhost:8017/healthz"
    @echo "  storage:    http://localhost:8013/healthz"
    @echo "  runtime-sandbox: http://localhost:8014/healthz"
    @echo "  runtime-server:  http://localhost:8015/healthz"
    @echo "  canvas: http://localhost:8012/healthz; mfe-canvas: http://localhost:3006"
    @echo "  platform:  http://localhost:3000"
    @echo "  mfe-admin: http://localhost:3001"
    @echo "  mfe-chat:  http://localhost:3005"
    @echo "  gateway:   http://localhost:8000"
    @echo "  telemetry: http://localhost:8008/healthz"
    @echo "  iam:      http://localhost:8002/healthz"
    @echo "  knowledge: http://localhost:8010/healthz"
    @echo "  tools:           http://localhost:8011/healthz"
    @echo "  svc-admin: http://localhost:8001/docs"
    @echo "  svc-chat:  http://localhost:8009/docs"

# ─── Build ──────────────────────────────────────────────────
# Usage: build [target]  target = frontend | backend | platform | admin | gateway | ...
build target="":
    @./scripts/build-target.sh "{{ target }}"

# Launch Desktop only. The development stack has its own lifecycle under just dev.
app:
    @pnpm --dir apps/desktop launch

playwright_version := "0.0.88"

# Refresh the reviewed Playwright inventory when changing the pinned server version.
gen-playwright:
    @pnpm --package=tsx@4.23.15 --package=@playwright/mcp@{{playwright_version}} dlx tsx packages/runtime-local/scripts/generate-playwright.mts

# Run the built-in browser tools' local MCP server until Ctrl+C.
playwright-mcp:
    #!/usr/bin/env bash
    set -euo pipefail
    port="$(node -p 'new URL(require("./plugins/playwright/mcp.json").mcpServers.playwright.url).port')"
    work="$(mktemp -d "${TMPDIR:-/tmp}/comer-playwright.XXXXXXXX")"
    trap 'rm -r -- "$work"' EXIT
    cd "$work"
    npx --yes @playwright/mcp@{{playwright_version}} --host 127.0.0.1 --port "$port" --browser chrome --isolated --no-webmcp --output-dir "$work"

# Install the local CLI for this user. Subsequent builds update the same executable.
install-cli: (build "cli")
    #!/usr/bin/env bash
    set -euo pipefail
    target="$PWD/apps/cli/dist/comer"
    entry="$HOME/.local/bin/comer"
    mkdir -p "$HOME/.local/bin"
    if [[ -e "$entry" || -L "$entry" ]]; then
        [[ -L "$entry" && "$entry" -ef "$target" ]] && exit 0
        printf 'Refusing to overwrite %s\n' "$entry" >&2
        exit 1
    fi
    ln -s "$target" "$entry"

[positional-arguments]
cli-package *args:
    @node apps/cli/scripts/package.mjs "$@"

[positional-arguments]
desktop-package *args:
    pnpm --dir apps/desktop package "$@"

build-frontend:
    @echo "Building frontend..."
    cd apps/frontend && just build

build-backend:
    @echo "Building backend Go and Node services..."
    cd apps/backend && just build-go && just build-node

build-images registry="local" tag="latest":
    cd apps/backend && just build-images {{ registry }} {{ tag }}

[positional-arguments]
publish-images *args:
    node scripts/publish-images-local.mjs --default "$@"

[positional-arguments]
publish-images-local target tag *args:
    node scripts/publish-images-local.mjs "$@"

# Build the ephemeral sandbox execution image used by Docker and Kubernetes.
build-sandbox-runtime registry="local" tag="latest":
    docker build -t {{ registry }}/sandbox-runtime:{{ tag }} -f apps/backend/services/runtime/sandbox-assets/runtime/Dockerfile .

# Regenerate the service's typed PostgreSQL queries from its migrations and SQL.
gen-sql service:
    cd apps/backend && just gen-sql {{service}}

# Report semantic REST API changes since a Git revision, including working-tree edits.
[positional-arguments]
openapi-changes base="HEAD":
    @node scripts/openapi-changes.mjs "$1"

# Generate Go, TypeScript and Python inner API SDKs from the versioned Protobuf contracts.
gen-proto:
    #!/usr/bin/env bash
    set -euo pipefail
    cd schemas/proto
    buf generate
    proto_files=()
    while IFS= read -r proto_file; do
        proto_files+=("${proto_file}")
    done < <(find . -name '*.proto' -type f -print | sort)
    uv run --project ../../apps/backend --group codegen python -m grpc_tools.protoc -I . --grpc_python_out=../../apps/backend/libs/inner-api-py/generated "${proto_files[@]}"
    pnpm --dir ../.. exec oxfmt --write 'apps/backend/libs/inner-api-ts/src/gen/**/*.ts'
    echo "✓ proto codegen done"

# ─── Cross-stack ────────────────────────────────────────────
sync:
    cp schemas/mcp/system-plugins.json apps/backend/services/admin/seed/system-plugins.generated.json
    node schemas/codegen/generate-chat-ui.mjs
    node schemas/codegen/generate-desktop.mjs
    cd apps/backend && just gen-openapi-all
    cd apps/frontend && just gen-client
    just gen-proto
    cd apps/backend && just gen-sql-all
    @echo "OK Schema synced"

# Add official AI Elements sources, e.g. ai-add @ai-elements/message --dry-run.
ai-add *args:
    @pnpm --dir apps/frontend/packages/ai-elements ui:add "$@"

# Add shadcn Base components, e.g. ui-add button --dry-run.
ui-add *args:
    @pnpm --dir apps/frontend/packages/design-system ui:add "$@"

# One JS/TS policy for frontend, Node services and repository scripts.
lint-ts:
    pnpm lint:ts oxlint.config.ts oxfmt.config.ts scripts packages apps/frontend apps/backend apps/cli apps/desktop
    pnpm format:ts:check

fmt-ts:
    pnpm format:ts

typecheck-ts:
    cd apps/backend && just typecheck-node
    pnpm --dir apps/frontend typecheck
    pnpm --filter @repo/runtime-local --filter @comer-ai/cli --filter desktop typecheck

# Native Ruff arguments, including paths, --fix, --check and --diff.
lint-py *args:
    @uv run --locked --project apps/backend ruff check "$@"

fmt-py *args:
    @uv run --locked --project apps/backend ruff format "$@"

check-py:
    @just lint-py
    @just fmt-py --check
    cd apps/backend && just typecheck-python

# Checks the staged snapshot; --all-files is available for a full audit.
pre-commit *args:
    @uv run --locked --project apps/backend pre-commit run "$@"

fmt:
    @just fmt-ts
    @just lint-py --fix
    @just fmt-py
    cd apps/backend && just fmt-go

lint:
    @just check-repo
    @just migrate-check
    cd scripts/dbmigrate && GOWORK=off go vet ./...
    @uv run --project apps/backend python scripts/check-services.py
    @just lint-ts
    @just check-py
    @just typecheck-ts
    cd apps/backend && just lint-go
    pnpm lint:ui-contracts
    cd apps/frontend && just boundaries

# Run all tests, or one target from test-list; trailing arguments go to that runner.
test *args:
    @node scripts/test.mjs "$@"

# Run tests affected by changes since base, including local uncommitted changes.
test-affected base="HEAD" scope="all" *args:
    @node scripts/test-affected.mjs "$@"

# List test target IDs and missing suites.
test-list:
    @node scripts/test.mjs --list

# List project IDs, paths, runtimes and dependencies; accepts --json.
repo-map *args:
    @node scripts/repo.mjs map "$@"

# Locate owner, instructions, candidate ADRs, consumers and tests for <path-or-target> [--json].
context *args:
    @node scripts/repo.mjs context "$@"

# Check the dependency graph, project skills, decision index and documentation links.
check-repo:
    @node scripts/repo.mjs check
    @node scripts/backend-architecture.mjs

# Read-only equivalent of CI's Go dependency consistency check.
check-go-modules:
    @node scripts/local-ci.mjs go-modules

# Preview or run local release checks, including committed changes since base.
ci-code base="origin/main":
    @node scripts/local-ci.mjs code "$@"

ci-plan base="origin/main":
    @node scripts/local-ci.mjs plan "$@"

ci base="origin/main":
    @node scripts/local-ci.mjs check "$@"

ci-release-plan base="origin/main":
    @node scripts/local-ci.mjs release-plan "$@"

ci-release base="origin/main":
    @node scripts/local-ci.mjs release "$@"

# Check local and remote refs, then push the selected HEAD while leaving uncommitted work untouched.
push remote="origin" branch="":
    @node scripts/local-ci.mjs push "$@"

# Aggregate static checks, behavior tests, and generated contract consistency.
check:
    @just lint
    @just test
    @just sync-check

# Regenerate all contracts and report modified, missing or untracked outputs.
sync-check: sync
    @bash scripts/check-generated.sh

status:
    @git status -sb
    @echo "---"
    @gh pr status 2>/dev/null || echo "(gh not authed)"

# ─── Deploy ─────────────────────────────────────────────────
# Render K8s manifest for an environment. Pipe to `kubectl apply` after review.
# Usage: just k8s-render prod
k8s-render env="dev":
    @./scripts/k8s-render.sh {{ env }}

# Diff the rendered manifest against what's deployed on the prod cluster.
# Requires KUBECONFIG configured for the target cluster.
k8s-diff env="prod":
    @./scripts/k8s-render.sh {{ env }} | kubectl diff -f - || true

# Spin up a local kind cluster and validate the prod overlay against a real
# kube-apiserver. Dry-run only (no pods scheduled). For end-to-end:
#   just k8s-kind-up --apply --build
k8s-kind-up *flags:
    @./scripts/k8s-kind-up.sh {{ flags }}

# Tear down the local kind cluster.
k8s-kind-down:
    @./scripts/k8s-kind-down.sh

# Backwards-compat alias for the older `just k8s-kind` recipe name.
alias k8s-kind := k8s-kind-up

# ─── Scaffolding ────────────────────────────────────────────
new-service name:
    ./scripts/new-service.sh {{ name }}

new-mfe name:
    ./scripts/new-mfe.sh {{ name }}

doctor:
    @./scripts/doctor.sh

# Build the policy-enforcing sandbox egress proxy.
build-sandbox-proxy registry="local" tag="latest":
    docker build -t {{registry}}/sandbox-proxy:{{tag}} -f apps/backend/services/runtime/sandbox-assets/proxy/Dockerfile .

# Requires Docker and prebuilt runtime/proxy images; executes real isolated commands.
test-sandbox-integration:
    pnpm --filter @backend/runtime run test:sandbox-integration
