# Project Monorepo

Python, TypeScript and Go services live in `apps/backend/`; React/Rspack
micro-frontends live in `apps/frontend/`. Run repository commands from the root.

## Mandatory terminal-architecture gate -- read before routing

Every agent must apply this gate before implementing a bug fix, refactor,
unification or architecture change. These rules are non-optional. A closer
`AGENTS.md` may add constraints but must not weaken, bypass or contradict them.

- **Define the terminal state before editing.** Trace entry point -> owner ->
  persisted state or transport -> consumers -> tests. State the one intended
  owner, source of truth and execution path, and list the paths, fields,
  adapters and state that become obsolete. Existing code proves current
  behavior; it does not justify preserving that design. If the terminal state
  is unclear, investigate it before writing implementation code.
- **Core Runtime architecture is source-gated.** Before proposing, implementing
  or approving a decision about Turns, messages, tool schema or execution,
  approvals, blocking user input, suspension and resumption, streaming,
  artifacts, cancellation, compaction or recovery, read the corresponding local
  Eve, Codex and pi modules that own the relevant lifecycle chain end to end--not
  entire repositories. Verify ownership, state machines and invariants. For the
  shared core, reuse applicable Eve source and port applicable Codex Rust
  execution semantics to TypeScript. Trace entry, transitions,
  side effects, failure, cleanup and tests; record the exact files and symbols,
  verified behavior, inference and intentional deviations. If that focused trace
  is incomplete or unavailable, report the design as unverified.
- **Replace in place; never layer by default.** Modify the owning path, migrate
  every in-scope producer, consumer, fixture, test, generated contract and
  current specification in the same change, then delete the superseded path.
  Do not add a second implementation and defer removal of the first.
- **Internal compatibility is forbidden unless proven necessary.** Do not keep
  dual reads, dual writes, fallback branches, parallel protocols, legacy-field
  parsing, translation shims, hidden feature flags or old UI, storage or
  publication paths merely to reduce the diff or risk. Do not use
  deduplication, idempotency skips or retry handling to mask a workflow that
  should have exactly one producer or side effect; enforce the single flow at
  its earliest owning boundary.
- **A transition requires evidence and an exit.** Simultaneous old and new
  behavior is allowed only for a concrete external consumer, persisted-data
  migration or rolling-deployment boundary. Before coding it, identify that
  boundary and define the transition owner, one-way migration, observability,
  removal trigger and final deletion step. Without all of these, do not build a
  compatibility layer. If live data is the only boundary, use the authorized
  greenfield reconstruction below. If an external deployed contract outside
  that reset scope requires coexistence, present its exact impact and obtain
  explicit authorization instead of silently preserving both designs.
- **Accept a greenfield reconstruction when it is the cleanest path to the
  correct terminal design.** Historical schema or data is not a reason to keep
  a structurally wrong architecture. When necessary, replace the in-scope
  migration history with a fresh `1.0.0.0` baseline and delete and recreate the
  scoped database. In that greenfield scope, data preservation and upgrade
  compatibility are explicitly not acceptance criteria, and this rule
  overrides the append-only migration default below. State the reset boundary,
  exact targets and deterministic rebuild path before execution; never touch a
  database or environment outside the task's declared scope.
- **Optimize for the maintained system, not the smallest patch.** Reject a
  locally convenient workaround when it creates another source of truth,
  lifecycle, persistence route or rendering contract. Prefer the abstraction
  that makes the valid state unavoidable and future changes local.
- **Prove removal before completion.** Search for superseded identifiers and
  paths, inspect the full diff for parallel models, and test the canonical flow
  and its protected invariant--including one producer and one side effect where
  relevant. Tests must not bless old and new behavior together. Any surviving
  transition is unfinished work and must be reported as such.

## Locate and route the task

Start with `just context <path-or-target>` to find the owner, applicable AGENTS
chain, dependencies, consumers and test command. Use `just repo-map` to list
projects; both commands support `--json`. Read only the relevant route and every
closer AGENTS file. See the
[CLI usage guide](scripts/README.md#agent-command-guide) for examples and limits.

| Task | Required route |
|---|---|
| Frontend UI/design-system/overlay | [frontend](apps/frontend/AGENTS.md) -> [DESIGN.md](DESIGN.md) -> closest AGENTS |
| Frontend non-UI | [frontend](apps/frontend/AGENTS.md) -> closest AGENTS |
| Backend service/library | [backend](apps/backend/AGENTS.md) -> closest AGENTS |
| Contracts/codegen | [schemas](schemas/AGENTS.md) |
| Infrastructure/deployment | [infra](infra/AGENTS.md) |
| VPS operations or data recovery | [infra](infra/AGENTS.md) -> [Single-VPS runbook](infra/single-vps/README.md#day-2-operations) |
| Registry mirror failure / domestic publish | [tooling](scripts/AGENTS.md) -> [registry recovery](infra/single-vps/README.md#recover-a-failed-cross-region-mirror) |
| Repository scripts/CI/test tooling | [tooling](scripts/AGENTS.md) |
| Architecture/business documentation | [documentation rules](docs/AGENTS.md) -> [current specs](docs/index.md) |
| Introducing, selecting or replacing a technology | Start with [tech-research](.agents/skills/tech-research/SKILL.md) |
| Refactoring an existing implementation or architecture | [refactor skill](.agents/skills/refactor/SKILL.md) |
| Full-stack feature | [backend](apps/backend/AGENTS.md), [contracts](schemas/AGENTS.md), [frontend](apps/frontend/AGENTS.md) |
| New service / MFE | [service](.agents/playbooks/new-microservice.md) / [MFE](.agents/playbooks/new-mfe.md) |
| Chat stream or custom `data-*`/`onData` | [stream contract](schemas/streaming/chat-uimessage-stream.md) |
| Behavior/config/contract/lifecycle change | [change verification](.agents/playbooks/change-verification.md) |

## Repository-wide invariants

- One primary agent owns a feature end to end. Helpers are limited to mechanical
  work, read-only exploration and independent review; never split frontend and
  backend ownership of one feature.
- Services never import another service's source or access its database. MFEs
  never import another app. Use declared transports/events, URL state, runtime
  events or backend state.
- Cross-stack and cross-service contracts belong in `schemas/`. Shared libraries
  contain proven infrastructure capabilities, never domain models.
- IAM owns identity, tenants/workspaces, membership and roles. Admin owns scoped
  operator configuration: providers, skills, integrations and app registry.
  Consumers fetch or cache authoritative state instead of replicating owner tables.
- Agent assembly is not a product or runtime concept. Do not add configurable
  Agents/Bots, factories/profiles, resolved-Agent contracts or per-Agent
  capability selection. Runtime and lower-level harness changes must follow the
  current [Agent Runtime decision](docs/ADR/agent-runtime.md), preserve one shared
  Turn/Step state machine in `packages/agent-runtime`. Cloud and Desktop inject host capabilities through
  `createSessionRuntime`. Use AI SDK model/message primitives and verify unfamiliar
  choices against the referenced primary sources.
- Reuse official AI SDK message, stream, tool and artifact primitives. Verify
  unfamiliar APIs against installed types/source; do not invent limits or
  orchestration policy.
- Outside a greenfield reconstruction authorized by the mandatory gate above,
  preserve stored data and deployment compatibility. Database changes follow
  the [migration contract](docs/开发规范/database-migrations.md): append versioned
  migrations, never rewrite applied history or reset data to make an upgrade pass.
- Put narrower rules in the closest AGENTS file. Do not copy owner-specific
  inventories or runbooks into this repository entry point.

## Work and verification

Before behavior edits, trace entry point -> implementation -> consumers -> tests.
State the observable result and protected invariant. Reproduce bugs with a focused
failing test before fixing them; if that is unavailable, state the gap. Lifecycle,
authorization, concurrency and retry changes need failure and cleanup coverage.

Use `just --list` and the [CLI guide](scripts/README.md) for command details.
`just test <target>` verifies one target; `just test-affected HEAD all --list`
previews affected suites. Use `just build <target>` for affected applications,
`just sync` for generated contracts and `just check-repo` for repository and
documentation consistency.

For ordinary code changes, run the tests that cover the change and lint the edited code.
Reuse those results for commit and push while the checked inputs are unchanged.
Add a local typecheck for a changed type boundary or a build when the deliverable
depends on packaging, code generation or build configuration. Remote CI runs the
complete code gate for the pushed SHA. Runner/discovery changes that
can alter every suite require root `just test`; repository-wide quality-policy
changes require root `just lint`; contract changes require `just sync` plus
producer and consumer verification. Multi-phase work follows the
[completion review](.agents/playbooks/change-verification.md#完成时核对).

Reuse passing checks until affected code changes. Missing dependencies, skipped
tests and absent suites are unverified, never passes. Distinguish tests, lint,
typechecks, builds and integration checks. Documentation-only work needs link,
command and consistency checks, not application builds. Review the final diff and
report actual results and gaps without creating a separate validation report.

## Editing and external state

- Preserve unrelated working-tree changes. Never reset, stage, rewrite or delete
  them. Do not hand-edit generated output, secrets or `.env*`; edit migrations,
  lockfiles and worktrees only when the task and owning rules require it.
- Apply fixes explicitly with the owning formatter or `--fix` command, inspect the
  diff and stage again. Do not run broad formatting merely because a commit is next.
- Prefer source, logs, tests and local APIs. Use browser/computer tools only when
  explicitly requested or when a claim requires real rendering or interaction.
- Update the current owning specification in place through
  [docs/index.md](docs/index.md). Git preserves history; do not append conflicting
  overrides or duplicate architecture manuals. Follow
  [ADR instructions](docs/ADR/AGENTS.md) for durable cross-boundary decisions.
- Commit and push only when authorized. Follow the
  [local CI loop](scripts/README.md#local-ci-and-fast-push), use `just push` for
  Git/ref safety and never bypass its failure with raw Git, force or hook
  overrides. The local environment includes GitHub CLI commands for listing,
  inspecting and watching remote workflow runs; see the local CI guide for
  examples. A successful push does not prove code quality, image publication or
  deployment success.
- Destructive recovery requires explicit user authorization and the owning
  runbook. Resolve exact targets first; never substitute a broader reset.
- Ask only when a remaining decision changes scope, product behavior or external
  state. Existing authorization remains valid within the agreed task.
- Use Conventional Commits with a scope, for example `fix(canvas): ...`.
