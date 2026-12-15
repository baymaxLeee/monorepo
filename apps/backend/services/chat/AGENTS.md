# Chat product app

Chat owns cloud product metadata. Runtime owns cloud messages, Turns and Sandbox execution. Tools owns media jobs.

- Chat owns product conversation metadata, user feedback and the mapping to one Runtime Session.
- Execution, message, file, approval and run routes are authenticated proxies to Runtime.
- Resolve authorized product selections and issue opaque model and tool grants for Runtime. Keep tool schemas and execution out of Chat. Local clients use platform owners directly. Never relay device inference or media through Chat.
- Never add model, tool, Sandbox, Workflow or run-journal code here.
- Cross-service creation uses Runtime idempotency and a durable local mapping.

Go entry points are `cmd/server/main.go` and `cmd/openapi/main.go`. Keep HTTP
wiring in `internal/api/http`, orchestration and wire projection in
`internal/application`, and PostgreSQL/Runtime adapters in
`internal/infrastructure`.

Run relevant tests from `just test backend/chat` and lint the changed code. Use `just build chat` for changes to the build or packaged entry points.
