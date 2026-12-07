# Chat product app

Thin Web Chat product boundary. Runtime owns messages, Turns, Agent execution,
Sandbox and durable Jobs.

- Chat owns product conversation metadata, user feedback and the mapping to one Runtime Session.
- Execution, message, file, approval and run routes are authenticated proxies to Runtime.
- As the upper product boundary, Chat may resolve authorized provider/media/plugin
  capabilities from their owners and forward the resolved snapshot to Runtime.
  Keep tool schemas and execution out of Chat; local-inference proxy routes only
  authenticate, resolve capabilities and relay requests for the shared host
  adapter.
- The local media proxy forwards the caller-owned reference upload envelope and
  the frozen authorized media capability unchanged in product semantics. It must
  not reinterpret tool schemas or let Runtime look up Admin or AI Gateway state.
- Never add model, tool, Sandbox, Workflow or run-journal code here.
- Cross-service creation uses Runtime idempotency and a durable local mapping.

Go entry points are `cmd/server/main.go` and `cmd/openapi/main.go`. Keep HTTP
wiring in `internal/api/http`, orchestration and wire projection in
`internal/application`, and PostgreSQL/Runtime adapters in
`internal/infrastructure`.

Run relevant tests from `just test backend/chat` and lint the changed code. Use `just build chat` for changes to the build or packaged entry points.
