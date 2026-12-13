import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { codePlan, goWorkspaceIssues, localImagePlatform, plan, push, releasePlan, verify } from "./local-ci.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "local-ci-"));
  const root = join(dir, "repo");
  const remote = join(dir, "remote.git");
  const bin = join(dir, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  git("config", "core.hooksPath", "/dev/null");
  mkdirSync(join(root, "apps"));
  writeFileSync(join(root, "apps/example.ts"), "before\n");
  git("add", ".");
  git("commit", "-m", "initial");
  const base = git("rev-parse", "HEAD");
  git("init", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");
  git("checkout", "-b", "feature");
  writeFileSync(join(root, "apps/example.ts"), "after\n");
  git("add", ".");
  git("commit", "-m", "change");
  writeFileSync(
    join(bin, "just"),
    `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'ci-code' && fs.existsSync('.git/move')) require('node:child_process').execFileSync('git', ['push', 'origin', 'HEAD~1:refs/heads/feature']);
if (process.argv[2] === 'ci-code' && fs.existsSync('.git/signal')) process.kill(process.pid, 'SIGTERM');
if (process.argv[2] === 'ci-code' && fs.existsSync('.git/fail')) process.exit(7);
if (process.argv[2] === 'ci-code' && fs.existsSync('.git/mutate')) fs.appendFileSync('apps/example.ts', 'mutation');
`,
    { mode: 0o755 },
  );
  const realGit = process.env.PATH.split(":")
    .map((directory) => join(directory, "git"))
    .find(existsSync);
  assert.ok(realGit, "git executable is available");
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'fetch' && fs.existsSync('.git/move-head')) {
  const moved = spawnSync(${JSON.stringify(realGit)}, ['commit', '--allow-empty', '-m', 'concurrent change'], { stdio: 'ignore' });
  if (moved.status !== 0) process.exit(moved.status ?? 1);
}
const marker = path.join(process.cwd(), '.git/move');
if (fs.existsSync(marker) && args[0] === 'ls-remote' && args.at(-1) === 'refs/heads/feature') {
  const countPath = path.join(process.cwd(), '.git/move-count');
  const count = Number(fs.existsSync(countPath) ? fs.readFileSync(countPath, 'utf8') : 0) + 1;
  fs.writeFileSync(countPath, String(count));
  if (count === 2) {
    const moved = spawnSync(${JSON.stringify(realGit)}, ['push', 'origin', 'HEAD~1:refs/heads/feature'], { stdio: 'ignore' });
    if (moved.status !== 0) process.exit(moved.status ?? 1);
  }
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  for (const command of ["pnpm", "uv", "docker", "buf"])
    writeFileSync(join(bin, command), `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  return { root, git, base, report: () => JSON.parse(readFileSync(join(root, ".git/agent-ci/result.json"), "utf8")) };
}

test("Go workspace policy pins one toolchain and shared dependency version", (t) => {
  const root = mkdtempSync(join(tmpdir(), "go-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backend = join(root, "apps/backend");
  for (const service of ["alpha", "beta"]) mkdirSync(join(backend, "services", service), { recursive: true });
  writeFileSync(
    join(backend, "go.work"),
    "go 1.27.0\n\ntoolchain go1.27.4\n\nuse (\n\t./services/alpha\n\t./services/beta\n)\n",
  );
  writeFileSync(
    join(backend, "go-platform.json"),
    JSON.stringify({
      schemaVersion: 1,
      toolchain: "go1.27.4",
      capabilities: { httpRouter: { module: "github.com/go-chi/chi/v5", version: "v5.5.0" } },
      requiredForServices: [],
    }),
  );
  for (const service of ["alpha", "beta"]) {
    writeFileSync(
      join(backend, "services", service, "go.mod"),
      `module example.com/${service}\n\ngo 1.27.0\n\ntoolchain go1.27.4\n\nrequire github.com/go-chi/chi/v5 v5.5.0\n`,
    );
    writeFileSync(
      join(backend, "services", service, "Dockerfile"),
      "FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine AS builder\n",
    );
  }
  assert.deepEqual(goWorkspaceIssues(root), []);

  writeFileSync(
    join(backend, "services/beta/go.mod"),
    "module example.com/beta\n\ngo 1.26.0\n\ntoolchain go1.26.3\n\nrequire github.com/go-chi/chi/v5 v5.3.2\n",
  );
  const issues = goWorkspaceIssues(root).join("\n");
  assert.match(issues, /uses Go 1\.26\.0/);
  assert.match(issues, /uses toolchain go1\.26\.3/);
  assert.match(issues, /divergent workspace versions/);
});
test("push skips the local code gate and relies on remote CI", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, ".git/fail"), "");
  await push(f.root, "origin", "feature");
  assert.equal(f.git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], f.git("rev-parse", "HEAD"));
});
test("push sends the selected HEAD and preserves staged, unstaged and untracked work", async (t) => {
  const f = fixture(t);
  const head = f.git("rev-parse", "HEAD");
  const tracked = join(f.root, "apps/example.ts");
  const untracked = join(f.root, "untracked.txt");
  writeFileSync(tracked, "staged\n");
  f.git("add", "apps/example.ts");
  writeFileSync(tracked, "unstaged\n");
  writeFileSync(untracked, "local\n");

  await push(f.root, "origin", "feature");
  assert.equal(f.git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], head);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("show", ":apps/example.ts"), "staged");
  assert.equal(readFileSync(tracked, "utf8"), "unstaged\n");
  assert.equal(f.git("ls-files", "--others", "--exclude-standard"), "untracked.txt");
  assert.equal(readFileSync(untracked, "utf8"), "local\n");
  assert.equal(existsSync(join(f.root, ".git/agent-ci/result.json")), false);
});
test("push rejects a destination other than the current branch", async (t) => {
  const f = fixture(t);
  await assert.rejects(push(f.root, "origin", "main"), /destination/);
  assert.equal(f.git("ls-remote", "origin", "refs/heads/main").split(/\s/)[0], f.base);
});
test("a concurrent commit during fetch stops the push", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, ".git/move-head"), "");
  await assert.rejects(push(f.root, "origin", "feature"), /HEAD changed/);
  assert.equal(f.git("ls-remote", "origin", "refs/heads/feature"), "");
});
test("a branch behind remote main is rejected before push", async (t) => {
  const f = fixture(t);
  f.git("checkout", "main");
  writeFileSync(join(f.root, "main-only.txt"), "remote main advanced");
  f.git("add", ".");
  f.git("commit", "-m", "advance main");
  f.git("push", "origin", "main");
  f.git("checkout", "feature");
  await assert.rejects(push(f.root, "origin", "feature"), /Integrate current remote main/);
});
test("a diverged remote destination is rejected before push", async (t) => {
  const f = fixture(t);
  f.git("checkout", "main");
  writeFileSync(join(f.root, "remote-only.txt"), "remote feature advanced");
  f.git("add", ".");
  f.git("commit", "-m", "advance remote feature");
  f.git("push", "origin", "HEAD:refs/heads/feature");
  f.git("checkout", "feature");
  await assert.rejects(push(f.root, "origin", "feature"), /Remote branch has diverged/);
});
test("check-induced changes invalidate verification and release the lock", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, ".git/mutate"), "");
  await assert.rejects(verify(f.root, f.base), /Files changed/);
  assert.equal(f.report().status, "failed");
  rmSync(join(f.root, ".git/mutate"));
  await verify(f.root, f.base);
  assert.equal(f.report().status, "passed");
});
test("invalid bases fail closed instead of selecting no tests", async (t) => {
  const f = fixture(t);
  await assert.rejects(verify(f.root, "missing-base"));
});
test("clean checkouts install workspace dependencies once before validating skills and repository guidance", () => {
  for (const files of [
    ["docs/ADR/agent-runtime.md"],
    ["scripts/guidance.mjs"],
    ["packages/agent-runtime/AGENTS.md", "packages/agent-runtime/src/index.ts"],
    ["scripts/README.md", "oxlint.config.ts"],
  ]) {
    const steps = codePlan("base", files);
    assert.deepEqual(steps.slice(0, 2), [
      ["root-dependencies", "pnpm", "install", "--frozen-lockfile"],
      ["repository", "just", "check-repo"],
    ]);
    assert.equal(steps.filter(([name]) => name === "root-dependencies").length, 1);
  }
});

test("tooling changes run tooling checks without application tests or builds", () => {
  const steps = codePlan("base-sha", ["scripts/test.mjs", "scripts/README.md"]);
  const rootDependencies = steps.findIndex((step) => step[0] === "root-dependencies");
  const toolingTests = steps.findIndex((step) => step[0] === "tooling-tests");
  assert.ok(rootDependencies >= 0);
  assert.ok(toolingTests > rootDependencies);
  assert.ok(!steps.some((step) => step[0] === "all-tests" || step[0] === "build"));
});
test("an empty diff has no code gate work", () => {
  assert.deepEqual(codePlan("base-sha", []), []);
});
test("mixed tooling and application changes keep the dependency-aware gate", () => {
  const steps = codePlan("base-sha", [
    "justfile",
    "scripts/reset-application-data.sh",
    "apps/backend/services/runtime/migrations/v1.0.0/v1.0.0.0.up.sql",
    "apps/backend/services/runtime/src/application/sessions.ts",
    "apps/frontend/apps/desktop/electron/runtime/journal.ts",
  ]);
  assert.equal(steps.filter((step) => step[0] === "root-dependencies").length, 1);
  assert.ok(steps.some((step) => step[0] === "tooling-tests"));
  assert.ok(steps.some((step) => step[0] === "test-backend/runtime"));
  assert.ok(steps.find((step) => step[0] === "frontend-tests").includes("desktop"));
  assert.ok(steps.some((step) => step[0] === "build-backend/runtime"));
  assert.ok(steps.some((step) => step[0] === "build-frontend/desktop"));
  assert.ok(steps.some((step) => step[0] === "migration-integration"));
  assert.ok(!steps.some((step) => ["all-tests", "contracts", "build", "lint-format-types"].includes(step[0])));
});
test("an explicit all base produces a complete gate", () => {
  const steps = codePlan("head-sha", null);
  assert.ok(steps.some((step) => step[0] === "all-tests"));
  assert.ok(steps.some((step) => step[0] === "migration-integration"));
  assert.ok(steps.some((step) => step[0] === "protobuf-lint"));
});
test("ordinary project changes scope lint, format, types, tests and builds to owners and consumers", () => {
  const steps = codePlan("base-sha", ["apps/frontend/packages/ai-elements/src/Conversation/index.ts"]);
  assert.ok(steps.some((step) => step[0] === "frontend-lint"));
  assert.ok(steps.some((step) => step[0] === "frontend-format"));
  assert.deepEqual(steps.find((step) => step[0] === "frontend-format").slice(-1), [
    "apps/frontend/packages/ai-elements/src/Conversation/index.ts",
  ]);
  assert.ok(steps.some((step) => step[0] === "frontend-types"));
  const uiContracts = steps.find((step) => step[0] === "frontend-ui-contracts");
  assert.ok(uiContracts.includes("apps/frontend/packages/ai-elements"));
  assert.ok(!uiContracts.includes("apps/frontend/packages/ai-elements/src/Conversation/index.ts"));
  assert.ok(steps.find((step) => step[0] === "frontend-boundaries").includes("@repo/ai-elements"));
  assert.ok(steps.find((step) => step[0] === "frontend-tests").includes("@repo/ai-elements"));
  assert.ok(steps.some((step) => step[0] === "build-frontend/chat"));
  assert.ok(!steps.some((step) => step[0] === "lint-format-types" || step[0] === "build"));
  assert.deepEqual(steps.find((step) => step[0] === "build-frontend/chat").slice(1), [
    "just",
    "--justfile",
    "apps/frontend/justfile",
    "--working-directory",
    "apps/frontend",
    "build",
    "chat",
  ]);
});
test("end-to-end chat changes stay inside chat owners and declared consumers", () => {
  const steps = codePlan("base-sha", [
    "apps/frontend/apps/chat/src/App.tsx",
    "apps/frontend/packages/ai-elements/src/Conversation/index.ts",
    "apps/backend/services/chat/internal/app/run.go",
  ]);
  const serialized = JSON.stringify(steps);
  assert.match(serialized, /frontend\/chat/);
  assert.match(serialized, /apps\/frontend\/packages\/ai-elements|@repo\/ai-elements/);
  assert.match(serialized, /backend\/chat/);
  assert.doesNotMatch(serialized, /frontend\/platform|frontend\/admin|backend\/admin|backend\/knowledge/);
  assert.ok(!steps.some((step) => step[0] === "all-tests" || step[0] === "build"));
});
test("chat app and service changes do not pull in unrelated consumers", () => {
  const steps = codePlan("base-sha", [
    "apps/frontend/apps/chat/src/App.tsx",
    "apps/backend/services/chat/internal/app/run.go",
  ]);
  const serialized = JSON.stringify(steps);
  assert.match(serialized, /frontend\/chat/);
  assert.match(serialized, /backend\/chat/);
  assert.doesNotMatch(serialized, /frontend\/canvas/);
});
test("the chat stream contract selects chat producers and consumers instead of the whole repository", () => {
  const steps = codePlan("base-sha", ["schemas/streaming/chat-ui.ts"]);
  assert.ok(steps.some((step) => step[0] === "contracts"));
  assert.ok(steps.some((step) => step[0] === "test-shared/agent-runtime"));
  assert.ok(steps.some((step) => step[0] === "test-backend/runtime"));
  assert.ok(steps.some((step) => step[0] === "test-backend/chat"));
  assert.ok(
    steps.some(
      (step) => step[0] === "frontend-tests" && step.includes("desktop") && step.includes("@repo/ai-elements"),
    ),
  );
  assert.ok(!steps.some((step) => step[0] === "all-tests" || step[0] === "build"));
});
test("SQL sources and migrations verify checked-in sqlc output", () => {
  for (const path of [
    "apps/backend/services/canvas/sqlc.yaml",
    "apps/backend/services/canvas/migrations/v1.0.1/v1.0.1.2.up.sql",
    "apps/backend/services/canvas/internal/infrastructure/persistence/sql/canvas_repository.sql",
  ]) {
    const steps = codePlan("base-sha", [path]);
    assert.ok(
      steps.some((step) => step[0] === "contracts"),
      path,
    );
  }
});
test("Drizzle-only Runtime migrations do not regenerate unrelated SQL and protobuf clients", () => {
  const steps = codePlan("base-sha", ["apps/backend/services/runtime/migrations/v1.0.0/v1.0.0.0.up.sql"]);
  assert.ok(steps.some((step) => step[0] === "migration-integration"));
  assert.ok(!steps.some((step) => step[0] === "contracts"));
});
test("area-level configuration changes widen only to their owning stack", () => {
  const steps = codePlan("base-sha", ["apps/frontend/vitest.config.mts"]);
  assert.ok(steps.some((step) => step[0] === "build-frontend/chat"));
  assert.ok(!steps.some((step) => step[0].startsWith("build-backend/")));
  assert.ok(!steps.some((step) => step[0] === "all-tests"));
});
test("a project manifest stays within its owner and declared consumers", () => {
  const steps = codePlan("base-sha", ["apps/frontend/packages/ai-elements/package.json"]);
  const serialized = JSON.stringify(steps);
  assert.match(serialized, /frontend\/chat/);
  assert.match(serialized, /frontend\/canvas/);
  assert.doesNotMatch(serialized, /frontend\/platform|frontend\/admin/);
});
test("Python libraries typecheck authored sources without treating generated stubs as inputs", () => {
  const steps = codePlan("base-sha", ["apps/backend/libs/inner-api-py/src/inner_api/client.py"]);
  assert.deepEqual(
    steps.find((step) => step[0] === "type-backend/inner-api-py"),
    ["type-backend/inner-api-py", "uv", "run", "--directory", "apps/backend/libs/inner-api-py", "mypy", "src"],
  );
});
test("the optional local diagnostic retains the canonical code and release plans", () => {
  assert.deepEqual(plan("base-sha"), [["code", "just", "ci-code", "base-sha"]]);
  const steps = releasePlan("base-sha", ["scripts/test.mjs", "apps/frontend/apps/chat/src/example.ts"], "linux/amd64");
  assert.deepEqual(steps[0], ["code", "just", "ci-code", "base-sha"]);
  const image = steps.find((s) => s[0] === "image-web");
  assert.ok(image.includes("linux/amd64"));
  assert.ok(!image.includes("--push"));
});
test("local image checks avoid cross-architecture emulation on Apple Silicon", () => {
  assert.equal(localImagePlatform("arm64"), "linux/arm64");
  assert.equal(localImagePlatform("x64"), "linux/amd64");
});
test("the release workflow invokes the canonical code gate on the pinned runner", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/build-images.yml"), "utf8");
  assert.match(workflow, /runs-on: ubuntu-24\.04/);
  assert.match(workflow, /run: just ci-code "\$\{TEST_BASE\}"/);
  assert.doesNotMatch(workflow, /uses: \.\/\.github\/workflows\/(?:backend|frontend|tooling|contracts)\.yml/);
});

test("remote movement immediately before push prevents the selected commit from being pushed", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, ".git/move"), "");
  await assert.rejects(push(f.root, "origin", "feature"), /Remote moved/);
  assert.equal(f.git("ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], f.base);
});
test("concurrent verification cannot overwrite the active result", async (t) => {
  const f = fixture(t);
  const running = verify(f.root, f.base);
  await assert.rejects(verify(f.root, f.base), /EEXIST/);
  await running;
  assert.equal(f.report().status, "passed");
});
test("documentation plans avoid application builds but retain tooling verification", () => {
  const steps = codePlan("base", ["AGENTS.md", "scripts/README.md"]);
  assert.ok(steps.some((step) => step[0] === "tooling-tests"));
  assert.ok(!steps.some((step) => step[0] === "build"));
});

test("a terminated diagnostic check fails and releases the verification lock", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, ".git/signal"), "");
  await assert.rejects(verify(f.root, f.base), /code failed/);
  assert.equal(f.report().steps.at(-1).signal, "SIGTERM");
  rmSync(join(f.root, ".git/signal"));
  await verify(f.root, f.base);
  assert.equal(f.report().status, "passed");
});

test("verification snapshots large staged diffs and still detects mutations", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "apps/example.ts"), "large change\n".repeat(100000));
  f.git("add", ".");
  await verify(f.root, f.base);
  assert.equal(f.report().status, "passed");
  writeFileSync(join(f.root, ".git/mutate"), "");
  await assert.rejects(verify(f.root, f.base), /Files changed during verification/);
});
