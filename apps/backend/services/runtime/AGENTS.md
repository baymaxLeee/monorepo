# Runtime app

Cloud Session host for product services. Read
[`docs/ADR/session-runtime.md`](../../../../docs/ADR/session-runtime.md) before changing lifecycle or role boundaries.

- Session, Turn, Item and workspace facts belong here. Chat owns product presentation.
- `@repo/runtime-core` owns the only interactive Turn/Step state machine. AI SDK
  performs one model step at a time; local tools and blocking Interactions are
  executed and resumed by the shared Runtime. A Turn is never a Workflow run.
- Run ordinary tools and artifacts through Sandbox. Use the Tools contract for search and generation. Tools owns its jobs, recovery, database and Workflow World.
- Idempotency lookup precedes state conflicts. Same key with different normalized input fails closed.
- A Session has at most one active Turn. The journal atomically consumes a queued Delivery, starts its Turn and claims the physical attempt. Only the transaction winner launches execution.
- Fence execution by attempt epoch. Process loss alone cannot revoke a writer. Sandbox guests receive no business credentials.
- Product tool declarations come from `@repo/runtime-core`. Chat authorizes
  the product operation and obtains separate model and tool grants from AI Gateway.
  Runtime injects Cloud execution and persistence adapters and passes the opaque
  tool grant to Tools. Only Tools resolves its subject and selects an authorized
  media provider. Runtime must never discover media credentials through Admin.
- Desktop and Cloud expose the same shared tools and observable lifecycle.
  Async tools retain admission until their terminal result and propagate
  cancellation to the durable job. Each host preserves reference MIME type,
  operation identity and ownership across Storage and Tools boundaries. Tools
  validates the selected provider's formats, reference counts and audio-only
  support before dispatch.

Run relevant tests from `just test backend/runtime` and lint the changed code. Use `just build runtime` for changes to the build or packaged entry points. Skipped PostgreSQL integration tests are unverified, not passes.
