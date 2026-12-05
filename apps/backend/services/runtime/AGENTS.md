# Runtime app

Execution kernel for Web Chat, Desktop, Canvas and future hosts. Read
[`docs/ADR/session-runtime.md`](../../../../docs/ADR/session-runtime.md) before changing lifecycle or role boundaries.

- Session/Turn/Item/Job/workspace execution facts belong here; Web product presentation stays in Chat.
- `@repo/agent-runtime` owns the only interactive Turn/Step state machine. AI SDK
  performs one model step at a time; local tools and blocking Interactions are
  executed and resumed by the shared Runtime. A Turn is never a Workflow run.
- Ordinary tools and artifacts run inline through Sandbox. Workflow is only for detached durable Jobs.
- API admission and Agent claims use committed state; detached jobs cross to the worker through the internal Runtime role contract.
- Idempotency lookup precedes state conflicts. Same key with different normalized input fails closed.
- A Session has at most one active Turn. The journal atomically consumes a queued Delivery, starts its Turn and claims the physical attempt. Only the transaction winner launches execution.
- Worker writes are fenced by attempt epoch; process loss does not prove the old writer stopped.
- Runtime business tables never query Workflow World tables. Sandbox guests receive no business credentials.
- Product tool declarations come from `@repo/agent-runtime`; this service injects
  Cloud execution/persistence adapters instead of redefining model-facing
  contracts. Runtime must not call Admin to discover media models or credentials:
  an authenticated upper product boundary resolves capabilities and injects the
  complete turn/tool configuration. Desktop and Cloud must expose the same shared
  tools and observable lifecycle; async tools retain admission until their
  terminal result and propagate cancellation to their durable Job.
- Cloud and local media adapters must preserve reference MIME type and ownership
  through Storage/task boundaries. Image jobs accept image references; video jobs
  accept image/video/audio references and validate exact formats, per-type counts
  and audio-only support against the frozen provider capability before dispatch.

Run relevant tests from `just test backend/runtime` and lint the changed code. Use `just build runtime` for changes to the build or packaged entry points. Skipped PostgreSQL integration tests are unverified, not passes.
