#!/usr/bin/env bash
# Compare generated files with the index so staged contract updates can be verified locally.
set -euo pipefail
outputs=(
  schemas/openapi/
  apps/backend/libs/inner-api-go/gen/
  apps/backend/libs/inner-api-ts/src/gen/
  apps/backend/libs/inner-api-py/generated/
  apps/backend/services/admin/internal/api/generated/
  apps/backend/services/admin/seed/system-plugins.generated.json
  'apps/backend/services/*/internal/infrastructure/persistence/sqlc/*'
  apps/backend/services/runtime/src/infrastructure/transport/schema/runtime-{worker,sandbox}.ts
  apps/backend/services/runtime/src/application/inference/generated/inference.ts
  packages/agent-runtime/src/protocol/generated/chat-ui.ts
  apps/frontend/packages/ai-elements/src/Conversation/lib/generated/chat-ui.ts
  packages/local-agent-runtime/contracts/{bridge,inference,app-server}.generated.ts
  apps/frontend/packages/shared/src/generated/desktop.ts
  'apps/frontend/packages/api/src/*-server.ts'
  apps/frontend/packages/api/index.ts
)
changes=$(git ls-files --modified --others --exclude-standard --deduplicate -- "${outputs[@]}")
if [[ -n "$changes" ]]; then
  printf 'Generated contracts differ from the index. Review and stage the intended outputs:\n%s\n' "$changes" >&2
  exit 1
fi
