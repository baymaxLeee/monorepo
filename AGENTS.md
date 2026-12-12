# Project Monorepo

Run commands from the repository root. One primary agent owns the feature end
to end. Limit authorized helpers to mechanical work, read-only exploration or
independent review. Never split frontend and backend ownership of a feature.
Closer instructions may add constraints. They must preserve the gates below.

## Start every task

1. Run `just context <path-or-target>` for each affected owner. Read the listed
   instructions from root to leaf, including files below the starting directory.
   Repeat for newly affected consumers. Use `just repo-map` for unknown targets.
   Both commands accept `--json`. See the [CLI guide](scripts/README.md#agent-command-guide).
2. Follow the matching routes below. Open required skills explicitly even if
   the client did not select them. Load only relevant topics.
3. **Before changing behavior**, trace entry → owner → storage or transport →
   consumers → tests. Identify the expected result, protected invariant,
   single source of truth, execution path and obsolete fields, adapters, state
   and paths. Investigate unclear ownership before editing. Reproduce a bug
   with a focused failing test first or explain the gap.

## Current specifications are part of the change

- **Before editing** any architecture, behavior, contract or lifecycle, use
  [docs/index.md](docs/index.md) and the [decision index](docs/ADR/README.md)
  to identify affected topics. Search by owner, behavior, old names and paths.
  Treat `just context` suggestions as starting points. Follow [docs rules](docs/AGENTS.md)
  and [ADR rules](docs/ADR/AGENTS.md) for decisions.
- **In the same change**, rewrite affected ADRs and current specifications in
  place, including diagrams, tables, service and UI docs, contracts and runbooks.
  Remove obsolete claims. Git keeps history. Never append overrides or duplicate
  a manual. Create a topic only under the ADR rules.
- **Before finishing**, compare the final code and tests to those claims,
  including failure and cleanup. Name the updated topics or explain why the
  existing decision still holds. Flag mismatches even if links and tests pass.
  Apply this check to reviews as well. See [verification](.agents/playbooks/change-verification.md).

## Required routes

| Task | Read |
|---|---|
| Backend service or library | [backend](apps/backend/AGENTS.md) |
| Frontend | [frontend](apps/frontend/AGENTS.md) and for UI, design system or overlays [DESIGN.md](DESIGN.md) |
| Contract or code generation | [schemas](schemas/AGENTS.md). Full-stack work follows all three routes above |
| Chat stream, `data-*` or `onData` | [stream contract](schemas/streaming/chat-uimessage-stream.md) |
| New service or micro-frontend | [service](.agents/playbooks/new-microservice.md) or [MFE](.agents/playbooks/new-mfe.md) |
| Infrastructure or deployment | [infra](infra/AGENTS.md). For VPS operations or recovery add [runbook](infra/single-vps/README.md#day-2-operations) |
| Scripts, CI or test tooling | [tooling](scripts/AGENTS.md). For registry mirrors or domestic publish add [recovery](infra/single-vps/README.md#recover-a-failed-cross-region-mirror) |
| Behavior, configuration, contract or lifecycle | [change verification](.agents/playbooks/change-verification.md) |
| Select, introduce or replace technology | [tech-research](.agents/skills/tech-research/SKILL.md) |
| Refactor, unify or rebuild | [refactor](.agents/skills/refactor/SKILL.md) |
| Review changes or recheck findings | [code-review](.agents/skills/code-review/SKILL.md) |
| Maintain project instructions or skills | [project guidance](.agents/README.md) and the built-in `$skill-creator` for skill changes |

## Architecture gates

- For fixes, refactors, unification and design changes, optimize for the maintained
  system. Replace the owning path in place. Migrate all in-scope producers,
  consumers, contracts, generated bindings, fixtures, tests and specs together.
  Delete superseded paths. Enforce one producer and one intended side effect at
  the first owning boundary. Never mask duplicate work with retries or deduplication.
- No internal dual reads/writes, old-field fallbacks, shims, parallel protocols,
  hidden switches or old UI, storage or publication paths. Coexistence requires
  a concrete external consumer, data migration or rolling deployment boundary.
  First identify its owner, one-way migration, observability, removal trigger
  and final deletion. For deployed contracts outside a reset scope, explain the
  impact and obtain explicit authorization before retaining both paths.
- Preserve data and deployment compatibility under the [migration contract](docs/开发规范/database-migrations.md).
  Append migrations. Never rewrite applied history just to pass an upgrade.
  When historical data alone obstructs the correct design, an authorized
  [greenfield rebuild](.agents/skills/refactor/SKILL.md#按明确边界执行绿地重建)
  may replace scoped history with a fresh `1.0.0.0` baseline and recreate only
  that database. State exact targets and deterministic rebuild first. Within
  that scope verify a clean rebuild without upgrade compatibility.
- Services cannot import another service's source or access its database.
  MFEs cannot import another app. Use declared transports, events, URL state
  or backend state. Cross-service and cross-stack contracts live in `schemas/`.
  Shared libraries hold proven infrastructure only. IAM owns identity, scopes,
  membership and roles. Admin owns scoped provider, skill, integration and app
  configuration. Fetch or cache owner state without replicating owner tables.

### Core Runtime

Before proposing, implementing or approving changes to Turns, messages, tool
schema or execution, approvals, blocking input, suspension, resumption, streams,
artifacts, cancellation, compaction or recovery, complete the [source trace](.agents/skills/refactor/SKILL.md#core-runtime-源码核验).
Report incomplete traces as unverified. Keep reference project names and aliases
out of source, identifiers, comments, tests and documentation. Preserve required
license notices and attribution.

Follow the [Runtime decision](docs/ADR/agent-runtime.md). One shared Turn/Step
state machine lives in `packages/agent-runtime`. Cloud and Desktop inject host
ports through `createSessionRuntime`. No configurable Agents/Bots, assembly
factories, profiles, resolved-Agent contracts or per-Agent capability selection.
Reuse official AI SDK model, message, stream, tool and artifact primitives.
Verify unfamiliar APIs against installed types/source and primary sources.
Do not invent limits or orchestration policy.

## Finish and verify

- Review the full diff including new files. Search removed names and paths,
  test the canonical flow and reject superseded behavior. Cover failures and
  cleanup for lifecycle, concurrency, authorization and retries. Prove single
  production and side effects where relevant. Disclose unfinished transitions.
- Run covering tests and lint edited code. Use `just test <target>` and
  `just test-affected HEAD all --list`. Typecheck changed type boundaries.
  Run `just build <target>` for packaging, codegen or build-dependent work.
  Contracts require `just sync` and producer/consumer verification. Runners or
  discovery affecting all suites require `just test`. Repository-wide quality
  policy requires `just lint`. Check docs, instructions and links with
  `just check-repo` and verify commands and claims directly. Docs alone need no app build.
- Reuse results while inputs are unchanged. Follow the [completion review](.agents/playbooks/change-verification.md#完成时核对)
  for multi-phase work. Report actual tests, lint, typechecks, builds,
  integrations and gaps separately in chat. Missing or skipped checks are
  unverified. No separate validation report.

## Safe operations

- Preserve unrelated changes. Never stage, rewrite, reset or remove them.
  Do not hand-edit generated output, secrets or `.env*`. Change migrations,
  lockfiles or worktrees only when required. Format only relevant files with
  the owning tool, inspect and re-stage intentional fixes when committing.
- Prefer source, logs, tests and local APIs. Use computer/browser tools only
  for requested interaction or claims that require real rendering.
- Ask only for unresolved decisions affecting scope, product behavior or
  external state. Reuse existing authorization. Destructive recovery requires
  explicit authorization, exact targets and the owning runbook.
- Commit and push only when authorized. Use scoped Conventional Commits and
  the [local CI loop](scripts/README.md#local-ci-and-fast-push). Push via
  `just push` only. Never bypass failures with raw Git, force or hook overrides.
  Verify remote CI, image publication and deployment separately from push.
