# Scripts

These scripts are implementation details behind root `just` recipes. Prefer
running `just <recipe>` from the repository root.

## Agent command guide

| When | Command | Result |
|---|---|---|
| Find a project or its exact target ID | `just repo-map [--json]` | Manifest-derived IDs, paths, runtimes and direct declared dependencies |
| Before editing a known path or target | `just context <path-or-target> [--json]` | Owner, root-to-leaf AGENTS paths, document routes and candidate ADRs, direct dependencies, transitive consumers and suggested test commands |
| Trace a wire contract | `just context schemas/proto/storage/v1/storage.proto --json` | Editable source, generated outputs, declared transport consumers and suggested checks |
| Generate Go, TypeScript and Python RPC bindings | `just gen-proto` | Regenerates all three SDKs from the Buf module |
| Review REST changes against a commit | `just openapi-changes [base]` | Reports additions, removals and semantic changes. Defaults to HEAD and includes working-tree edits |
| After changing dependencies, instructions, skills or docs | `just check-repo` | Checks the project graph, backend dependency direction, project skill entries, ADR index and local Markdown links and sections |
| Find runnable suites and coverage gaps | `just test-list` | Test target IDs and missing suites |
| Preview tests affected by the working changes | `just test-affected HEAD all --list` | Selected targets only; does not execute tests |
| Run the selected affected tests | `just test-affected HEAD all` | Native test runners and their results |

Start with `repo-map` if the owner is unknown, then use `context` and read its
listed instructions before editing. For example:

```bash
just context frontend/@repo/ai-elements
just context apps/backend/services/runtime/src/application/agent --json
just context scripts/repo.mjs
just test-affected HEAD frontend --list
```

- Use exact target IDs from `repo-map`; frontend packages keep `@repo/`, CLI and Electron use `client/cli` and `client/desktop`. Root cross-stack packages use `shared/<directory>` IDs.
  Context also accepts repository paths, including files not yet created.
  For unmapped paths outside discovered projects, follow their directory
  instructions and the returned repository checks.
- `--json` is available on `repo-map` and `context` for structured consumption.
  Context lists paths without printing rule contents or executing tests.
  `instructions` selects the first nonempty `AGENTS.override.md` or `AGENTS.md`
  per directory. Read those files explicitly. The CLI cannot see the client's
  working context, fallback configuration or global instructions.
  Use the actual file path to pick up instructions below a project root.
  `decisions` suggests optional topics. For a project ID, prefer
  the project's own ADR links. For a file or subdirectory, show ADRs linking
  to that path or subtree first, then the closest project-local guide's ADR
  links. If neither matches, use links into the owning project. Wire files
  can use the provider's guide. No owner means path matches only.
  Search the [index](../docs/ADR/README.md) by behavior to catch missing links.
  `routes` includes an existing service or MFE spec with a matching directory name.
- `test-affected [base] [scope] [--list]` defaults to `HEAD` and `all`.
  Scope is `all`, `frontend`, `backend`, `client`, `shared` or `tooling`, not an individual target.
  Supply both positional arguments before `--list`. HEAD includes staged,
  unstaged and untracked changes; use the PR base SHA to include committed work.
  For a single target use `just test frontend/@repo/ai-elements`.
- Dependency and consumer results describe declared workspace dependencies.
  For wire contracts, context also follows service transport bindings and includes
  declared consumers of the generated frontend package. Trace events and runtime federation separately. `check-repo`
  does not inspect source imports, validate document claims or run application
  tests; use the routed checks and root verification policy as well.
- A successful preview is not a test pass. Missing suites, skipped tests and
  unavailable dependencies remain unverified. Selection fallbacks and runner
  policy are specified in the [test policy](../docs/开发规范/testing.md).

## Code quality and staged checks

`just check-repo` runs [the backend import check](backend-architecture.mjs) for Go, TypeScript and Python.
It parses TypeScript from the workspace and uses an isolated Python interpreter for Python imports.
The [architecture decision](../docs/ADR/architecture.md) defines the remaining source and import pairs.
Delete a pair as soon as its owning dependency is removed. Run `node --test scripts/backend-architecture.test.mjs`
to exercise rejected examples and the stale entry check.

Run from the repository root. Commands call the official tools directly;
frontend, backend, local development, agents and CI use the same root configs.

| Command | Scope and behavior |
|---|---|
| `just lint-ts` | Oxlint + Oxfmt check for all JS/JSX/TS/TSX/MTS/CTS, including Node backend, build config and scripts |
| `just typecheck-ts` | TS7 checks across the root Node workspace, including backend, frontend and shared packages |
| `just fmt-ts` | Oxfmt writes for the same source scope |
| `just lint-py [paths/flags...]` | Ruff lint, including scripts and infrastructure; accepts native `--fix` / `--output-format json` |
| `just fmt-py --check [paths...]` | Ruff format check; omit `--check` to write, or use `--diff` to preview |
| `just check-py` | Ruff lint + format check and per-project strict mypy |
| `just pre-commit` | Check the staged snapshot, including partially staged files, without modifying it |
| `just pre-commit --all-files` | Audit all tracked source files, useful after changing quality configuration |
| `just lint` | All language checks, typechecks, boundaries and repository checks |

Scoped examples: `just lint-py apps/backend/services/knowledge`,
`just fmt-py --diff scripts/check-services.py`, and
`pnpm lint:ts apps/backend/services/runtime`. For a single JS/TS file, use
`pnpm exec oxfmt --check <path>` or `--write` with the same root config.
Python tools are locked by `apps/backend/uv.lock`; Oxc by root `pnpm-lock.yaml`.
Generated code and migrations stay excluded, including staged explicit paths.

The root lint config defaults to Node. Browser app/package sources reject Node builtin imports
(including literal dynamic imports, `require`, re-exports and type imports) and
ambient Node globals; locally declared bundler constants remain valid. Frontend
test/spec files and `test`/`tests`/`__tests__` directories allow Node plus jsdom.
JavaScript checks undefined globals with Oxlint; TypeScript uses TS7. Node
tsconfigs exclude DOM while retaining native web APIs through Node types.
Tooling regression tests use the root workspace's lint tools and TS7 checker;
`just install` and CI install that workspace once.

`.pre-commit-config.yaml` uses local hooks to reuse those installed tools;
`just install` installs the dependencies. Checks are read-only. After an explicit
fix, review and re-stage changes before rerunning. Typechecks and behavior tests
remain required separately; staged checks do not replace CI.

To enable automatic checks on machines without managed hooks, run the official
`uv run --locked --project apps/backend pre-commit install`. Do not unset or
replace an existing managed `core.hooksPath`; use `just pre-commit` explicitly
there, or have the hook owner integrate the command.

## Local CI and fast push

`just ci-code [base]` is the canonical code gate executed authoritatively by the
`build-images` GitHub workflow and available locally as an explicit diagnostic.
It owns frozen dependency installation, static checks, affected behavior tests,
contract consistency and application builds. `just push` does not execute this
graph: focused checks happen during development and the complete gate runs once
remotely for the pushed SHA.
For ordinary project source changes it resolves the owner and declared transitive
consumers. Format and source lint receive only changed files; typechecks, tests and
builds run for the affected owners and consumers. Cross-stack Chat stream contracts map directly to their Chat producer
and consumers instead of selecting the repository. Documentation and repository
tooling changes use repository/tooling checks only. Project manifests stay with
their owner and declared consumers. Unmapped stack/global configuration, contracts
and other unknown impact fall back to the corresponding stack or full gate because
a narrower result would be unreliable.

`just ci-plan [base]` prints JSON with the resolved merge base, all changed files
(including committed work) and exact commands. `just ci [base]` runs the same
code gate sequentially with `CI=true`, stops on the first failure and writes logs plus
`result.json` under the worktree's Git directory (`git rev-parse --git-path agent-ci`).
The default base is `origin/main`; fetch it first when using these diagnostic
commands. Missing bases fail closed. Results are diagnostic evidence.

The code gate installs only the dependency families selected by the diff, then
runs scoped lint/type checks, affected tests and affected application builds.
Documentation and tooling changes install the locked Node workspace before
`just check-repo` so the skill validator can load the declared YAML parser.
Mixed application and tooling plans share this installation. Contract regeneration runs
only for contract sources or a service that actually owns sqlc output. A
Drizzle-only migration runs database migration integration without regenerating
unrelated OpenAPI, protobuf or sqlc clients. Unknown ownership and an explicit
`all` base still fail safe to the full repository gate.

`just check-go-modules` verifies that every `apps/backend/go.work` member pins the
workspace Go language and exact toolchain, Docker builders use that toolchain, and
shared direct dependencies do not drift between modules. It also runs
`GOWORK=off go mod tidy -diff` per module so workspace resolution cannot hide an
incomplete standalone manifest. Go deliberately has no pnpm-style central version
catalog; `apps/backend/go-platform.json` supplies the repository policy catalog
for capability choices and exact stable versions while the independently deployable
modules remain the Go module facts consumed by the compiler.
Migration-related edits add disposable PostgreSQL integration tests. Production
image builds are intentionally not part of `just push`: GitHub builds affected
images on native `linux/amd64` after the code gate. Use `just ci-release-plan`
and `just ci-release` only when explicitly validating image or release-pipeline
changes locally; they build affected images for the local native Linux architecture
with `--load`, without publishing. This avoids treating Apple Silicon QEMU faults
as application failures. Protobuf changes additionally require local `buf` lint
and format checks. Documentation-only diffs run repository and tooling checks.
Agent/editor instructions, lint/format/pre-commit configuration and tooling workflows
also reuse existing immutable images; when mixed with runtime source, they do not widen
the source-derived image set.

GitHub jobs use the pinned Ubuntu 24.04 image. `mise.toml` pins Node, pnpm,
Python, uv, Go, just and Buf. When upgrading pnpm, update both `mise.toml` and
`packageManager` in the root `package.json`, then run `mise install pnpm` and
`pnpm install` to refresh `pnpm-lock.yaml`.

Docker/buildx and the pinned toolchain must be available locally. The code gate
installs selected dependencies and may regenerate affected contract output.
It does not auto-fix source. Changes to tracked or untracked source during checks fail
the run. Existing empty-suite policy is preserved, including failures for selected
projects without tests; a broader suite's UNTESTED notice is not coverage.

Agent procedure:

1. Locate the owner with `just context`, state observable acceptance criteria and
   protected invariants, and reproduce a bug with a failing behavior test.
2. For ordinary changes, run the relevant tests and lint the edited code during development. Reuse these results for commit and push. Apply scoped Oxfmt,
   Ruff or gofmt fixes, inspect the diff, and preserve unrelated changes. Use
   `just fmt` only when the entire formatting scope belongs to the task.
3. Use `just ci-plan origin/main` to inspect the remote code gate when scope is
   unclear, and `just ci origin/main` only as an explicit diagnostic. Do not run
   it merely to repeat focused checks before commit or push.
   Use `just ci-release-plan origin/main` and `just ci-release origin/main` only
   for explicit image/release-pipeline work. Read the first failed step's log,
   fix its cause and repeat. Do not remove assertions, add skips, relax timeouts
   without diagnosis, or suppress an empty suite. Missing tools/services are
   blockers to verification, not passing results.
4. Review the complete diff against the requirement, including consumers and
   failure/cleanup paths. Stage only task files. Run `just pre-commit` only when
   equivalent focused format/lint checks have not already covered the staged
   snapshot; committing is not a reason to repeat tests or builds. Generated-contract
   differences need review and commit; `sync-check` compares generated files with
   the Git index and reports new untracked outputs.
5. `just push origin <current-branch>` records the current HEAD and leaves
   staged, unstaged and untracked changes untouched. It fetches remote main
   and the destination and rejects a branch behind main or a diverged
   destination. It rechecks HEAD and the remote refs
   before pushing the recorded SHA. If a ref moved, review the new commits
   before retrying. It runs no lint, test or build. New feature branches are
   supported. Main is the integration branch. Custom release destinations are
   unsupported.

The local environment includes GitHub CLI. `gh run list --commit <sha>` lists
workflow runs for a commit, `gh run view <id> --log-failed` shows failed logs,
and `gh run watch <id>` streams a run's status. These commands expose remote CI,
image publication, mirroring and deployment state separately from local results.

`just push` intentionally neither runs nor reuses a local code-gate result. It is
a fast Git transport-safety command; remote `build-images.quality` is the single
complete code gate for the pushed SHA and blocks image publication on failure.
The command never stashes, commits, force-pushes or replaces company-managed Git
hooks. Concurrent local diagnostic checks in the same worktree are rejected. If a process is killed,
confirm it has stopped before removing the Git-local `agent-ci/lock` directory;
rerun the gate from the start. Logs may contain application test output; keep
them local and review before sharing.

This CLI cannot prevent someone from invoking raw Git or editing the gate. Without
remote branch rules, quality failures are detected after a direct push; the
workflow still fails closed before image publication and deployment. For pre-merge
enforcement across clients, configure remote branch rules requiring PRs and
successful checks and restrict bypass permissions. These external settings are
not changed by the CLI. Local checks cannot prove registry credentials, mirror
connectivity or production deployment success. Remote CI is the authoritative
record of those workflows; service-specific end-to-end checks follow their
owning routes.

### Registry mirror recovery

`mirror-images` normally copies only rebuilt immutable images and retags reused
digests. If cross-region registry access makes that unreliable, prewarm the
domestic registry from the exact immutable GHCR release. Rebuilding the same
source locally is useful as a fallback, but package-manager and builder metadata
can change layer digests, so it cannot guarantee that the later mirror transfer
will hit every blob.

Commit and verify the intended change first. Wait for `build-images` to publish
the matching GHCR tag, log Docker in to both registries, and run the project
default. It processes every image when no service names are supplied:

```bash
just publish-images
```

The default fixes this repository's GHCR source, Aliyun target, current
`sha-<HEAD8>` tag and `main` alias. Pass service names only to resume a subset,
or `--dry-run` to print the full plan without contacting Docker or either
registry. Credentials remain in Docker's credential store and are never fixed in
the repository.

The command rejects dirty worktrees and tags that do not identify current HEAD.
In `--from` mode it compares every source and target manifest digest, transfers
only mismatches with bounded retries, verifies exact equality, and publishes
aliases only after the whole requested immutable set verifies. Re-running is
resumable because matching digests are skipped. This is the cache-guaranteeing
path: the later mirror job references the same immutable GHCR manifests and finds
their blobs in the target registry. It reads existing Docker credentials and never
accepts credentials as arguments. The advanced equivalent is:

```bash
just publish-images-local <target-prefix> sha-<HEAD8> \
  --from <source-prefix> --alias main
```

To build and publish all image definitions from the clean local checkout instead,
use the same command without `--from`; add `--rebuild` to replace already-present
immutable tags. This builds `linux/amd64` with the same contexts and Dockerfiles as
CI, but its output is not asserted to have GHCR-identical digests. Push the matching
commit. GitHub CLI exposes the build, mirror and deploy workflow status; registry
publication alone is not deployment success.

For reliable local builds from mainland China, the command supplies domestic Go
and Debian mirrors while every Dockerfile keeps its official default for CI.
Override them when needed with `LOCAL_IMAGE_GOPROXY`, `LOCAL_IMAGE_GOSUMDB`,
`LOCAL_IMAGE_DEBIAN_MIRROR`, `LOCAL_IMAGE_NPM_REGISTRY`, and
`LOCAL_IMAGE_COREPACK_NPM_REGISTRY`; these variables must contain repository
endpoints, never credentials. Corepack defaults to the official npm registry
because mirrors that return relative tarball URLs are not Corepack-compatible.

The design applies [Claude Code's distinction between instructions and enforced checks](https://code.claude.com/docs/en/best-practices).
Acceptance-driven iteration and resumable evidence follow
[Anthropic's agent harness guidance](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents).
Repository commands enforce pass/fail; the agent diagnoses and repairs failures.

## Lifecycle

- `install-deps.sh`: installs tool-managed dependencies, frontend packages,
  backend Python workspace packages, Go service modules, and local `.env` files.
- `db-bootstrap.sh` waits for PostgreSQL, runs Workflow setup with the Tools environment,
  creates every service-owned PostgreSQL database/role,
  applies pending versioned SQL without discarding data, seeds Admin configuration, and
  bootstraps the IAM super-admin.
- `db-migrate.sh`: validates immutable SQL history and applies pending versions in
  one locked transaction; root `just migrate-up <service> [target]` and explicit
  `just migrate-down <service> <target>`. SQL lives in `migrations/<release>/<release>.<step>.up.sql`
  and optional `down.sql`;
  missing reversals fail closed. `migration_audit` retains UP/DOWN execution checksums.
- `db-checksums.sh`: explicit per-version manifest generation and read-only catalog
  verification through `just migrate-checksums` / `just migrate-check`.
- `dbmigrate/`: pinned Goose transaction execution with the repository version-directory
  and checksum adapter. Registered service Go migrations share the SQL transaction
  and ledger; `just test tooling` includes its Go unit tests.
- `tests/test-db-migrate.py`: disposable PostgreSQL integration tests for upgrades
  and failure recovery; root `just test-db-migrations`.
- `reset.sh`: canonical public dispatcher for `just reset dev|vps`. It selects
  the environment owner without duplicating destructive lifecycle logic. Reset
  removes runtime data but never prunes or deletes Docker images.
- `reset-application-data.sh`: local full-volume reset owner. It recreates every
  service database plus the Workflow database, clears Storage/Redis/ClickHouse
  state, then delegates to the canonical `just up` lifecycle so PostgreSQL,
  Redis, ClickHouse, observability and the Sandbox proxy/egress boundary are all
  ready when reset returns. Docker images are never pruned or removed. Quit
  Comer before running `just reset dev`. After it succeeds, run `just dev`
  directly. Reset removes the entire default `~/.comer` directory without a
  backup, including the desktop profile, native login, CLI settings and all
  local sessions. For a custom `COMER_HOME`, pass the same absolute path to
  reset. Only identity partitions under `sessions/` are removed in that case.
- `dev-preflight.sh`: checks that local infra and frontend dependencies exist
  before starting the dev stack, including caller/receiver service credentials.
- `sync-dev-service-identities.py` reads each development caller's unique
  `INTERNAL_API_TOKEN` and checks its receivers' `INTERNAL_SERVICE_TOKENS`.
  `just install` creates missing files from service templates, then runs
  `--fix` to synchronize receiver maps. Missing, shared or invalid caller
  credentials stop synchronization. `--sync-examples` operates on template
  maps only. Provider and search credentials belong to AI Gateway and Tools
  respectively and stay in their owners' files.
- `dev-orchestrator.sh`: starts `Procfile.dev` with an installed process
  manager, falling back to `dev-stack.mjs`.
- `dev-stack.mjs`: runs the same Procfile commands for `just dev-shell` and the
  fallback. The first exit stops only the process groups started by this run.
- `doctor.sh`: checks required tools and local Docker services.

## Tests

- `test.mjs`: dispatches root `just test [target] [args...]` to native Go/Node,
  pytest and frontend Vitest. `just test-list` lists targets and empty suites.
- `test-cli.test.mjs`: exercises discovery, scoping, empty suites and failure
  propagation; run `just test tooling`.
- `test-affected.mjs`: powers `just test-affected [base] [scope] [--list]`.
  The default base is HEAD; tracked and untracked local edits are included.
  Node package edits select the owner and transitive declared consumers;
  manifests, unresolved dependencies and Python/Go shared libraries select their
  stack. Global configuration or an unavailable base selects all scopes.
  `test-affected.test.mjs` verifies selection and Git change discovery.

## Repository context

- `repository.mjs`: discovers owners and Node dependency edges from existing
  manifests; shared by test discovery, impact selection and context queries.
- `repo.mjs`: powers `just repo-map [--json]`,
  `just context <path-or-target> [--json]` and `just check-repo`. Context lists
  directory rules without loading product source or environment contents.
- [guidance.mjs](guidance.mjs) derives candidate ADRs from existing links.
  Apps and services need a nonempty instruction file in their project directory.
  Libraries may inherit rules without a local file.
  `just check-repo` checks relative inline links and simple Markdown heading
  fragments in guidance, current docs, schemas and app/package READMEs.
  Use stable headings and link each current ADR exactly once from [the decision index](../docs/ADR/README.md).
  Project skills require a matching directory and lowercase hyphenated name,
  a nonempty description and instructions. Duplicate names and copies of the
  built-in `skill-creator` and `skill-installer` fail the check. These are project
  checks. They do not test skill activation or the accuracy of prose.
  The dependency graph rejects unresolved local dependencies, cycles and
  dependencies on deployable apps or services. Source import and tag
  enforcement remains with the native stack checks.

## Helpers

- `build-target.sh`: dispatches root `just build [target]` to frontend/backend
  build recipes.

## Scaffolding

- `new-service.sh`: creates a Python service skeleton.
- `new-mfe.sh`: creates a Module Federation remote skeleton.

Runtime server loads `apps/backend/services/runtime/.env` and sandbox loads `.env.sandbox` in the same directory. Tools and Workflow setup use `apps/backend/services/tools/.env`. `just install` creates missing development files. Run `python3 scripts/sync-dev-service-identities.py --fix` after changing a caller credential. `just dev-preflight` validates these identities without rewriting configuration.
