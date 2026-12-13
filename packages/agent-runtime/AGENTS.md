# Shared Runtime Agent harness

Follow the current [Agent Runtime decision](../../docs/ADR/agent-runtime.md). This
portable package is consumed by Runtime server and the Local App Server worker.

## Mandatory upstream source review

**Before proposing, implementing or approving any change in this package,
including a small bug fix, complete the [source trace](../../.agents/skills/refactor/SKILL.md#core-runtime-源码核验)
for all three upstream repositories.**

1. Read the relevant implementations and tests in **eve** (Session control),
   **codex** (execution) and **pi** (agent loop). Follow each call path from
   entry through the decision, state change, side effects and cleanup. Check
   the relevant failure, cancellation and recovery paths.
2. Before choosing a solution, report each revision, file, symbol and verified
   behavior in chat. If a project delegates or lacks the responsibility, show
   where its boundary lies. If a required trace is incomplete, mark it
   unverified and stop before deciding or editing the affected path.
3. Compare the three implementations with the shared Runtime and both hosts.
   Derive the fix and regression tests from the verified invariants. Reuse
   established implementations or port their semantics. Explain necessary
   differences with concrete local constraints. Never invent orchestration
   rules or infer behavior from API names or documentation alone.

Report comparisons in chat. Follow the [root naming and license rules](../../AGENTS.md#core-runtime).

## AI SDK evolution and technology choices

Evaluate Vercel AI SDK and related packages in this order. Each choice must
preserve the higher priorities.

1. **Correct end state.** Define the expected outcome first. Verify that
   user-visible results, durable facts and side effects agree after success,
   failure, cancellation and recovery.
2. **Sound architecture.** Identify who decides, who commits state and who
   executes each effect. Keep one authoritative path across Cloud and Desktop.
3. **Improve the existing design.** Show a concrete gain in capability,
   maintainability, reliability or efficiency on a real workload.

Decide dependency upgrades and architectural changes separately. Never
refactor just to upgrade, try a new API or follow an official example. Prefer
official primitives when they solve the problem within existing boundaries.
For example, the SDK can validate messages while the Runtime decides when to
compact history and which checkpoint to commit.

When an official capability or design could reshape the architecture, compare
the current design, incremental adoption and a redesign against the same
scenarios, including failure and recovery. If the evidence confirms a
fundamental architectural improvement, **you must refactor the affected path
in place**. Apply the design even when only part of the SDK implementation
fits. Migrate consumers, contracts, tests and documentation together and
remove the superseded path.

## Runtime boundaries

- `runSessionLoop` admits queued Turns or requests recovery.
  `SessionExecution.next` waits for committed observations.
  `driveKernel` selects the next step from the Session projection. Check the
  [Session decision](../../docs/ADR/session-runtime.md) and [tool execution](../../docs/ADR/tool-execution-and-interactions.md)
  when changing their invariants.
- This package owns the Turn/ModelRun/Call/Interaction state machine,
  AI SDK single-ModelRun adapter, delivery inbox,
  context/instruction projection, tool manifest/outcome,
  local Call executor, execution authority, Interaction/approval policy and
  portable tool registry. Do not add Agent factories/profiles or a second loop,
  permission model, prompt assembler or tool protocol.
- Hosts inject model, sandbox, persistence, process and observation capabilities
  plus only their real domain manifests. Duplicate tool names fail closed; hosts
  do not enumerate shared manifests independently.
- Cloud and Desktop are one product surface. A product tool has one shared name,
  input/output schema, exposure, discovery text, policy, UI metadata and visible
  lifecycle here; each host injects only its implementation port. A host must not
  omit or independently redefine a tool available in the other host. Long-running
  media tools are deferred on both hosts and become callable only after
  `tool_search` discovery. Cover every product-tool change with cross-host catalog
  and interaction tests.
- Reference media is part of that shared product contract: both hosts accept
  conversation uploads for reference-guided generation. Image generation accepts
  image references; video generation accepts image, video and audio references.
  Keep handles and MIME types host-neutral here, and enforce provider-specific
  formats/counts only in the injected implementation capability.
- Keep host concerns out: no service source, database, Electron API, credentials,
  Admin/provider lookup, cloud Storage or host filesystem implementation. The
  package must never resolve product configuration itself or depend upward on an
  owning service; resolved capabilities and concrete adapters enter through host
  injection.
- Preserve AI SDK native model, message, ToolCall/ToolResult, provider-tool,
  UIMessage and cancellation primitives. Durable local approval is the shared
  Runtime Interaction protocol, not AI SDK local `execute` continuation.
- Terminal and process services are owned by one logical Turn. Stop, failure and
  Turn completion close their handles; a later Turn never resumes an old
  `session_id`. Only an explicit durable Job may outlive the Turn.
- Before choosing the next action, the live owner waits until its commit publisher has delivered the journal prefix used for that decision. Both hosts tail by journal position, including writes from other session handles.
- Export one public root API. Hosts never import implementation paths. Only
  host tests may import `@repo/agent-runtime/testing`. Keep test fixtures and
  low-level transition helpers out of the production root.

Run `just test shared/agent-runtime`, both host tests/builds and root lint for
public lifecycle, manifest or protocol changes.
