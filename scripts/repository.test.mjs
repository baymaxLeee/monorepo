import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { navigationErrors } from "./guidance.mjs";
import { checkRepository, contextFor } from "./repo.mjs";
import { consumersOf, discoverProjects, graphErrors } from "./repository.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "repository-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, value = "") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  return { root, write };
}

test("context returns root-to-leaf instructions for new files and separates same-named stacks", (t) => {
  const { root, write } = fixture(t);
  for (const path of ["AGENTS.md", "apps/backend/AGENTS.md", "apps/backend/services/chat/AGENTS.md"])
    write(path, "# Guidance");
  write("apps/backend/services/chat/go.mod", "module example.com/chat\n");
  write("apps/frontend/apps/chat/package.json", { name: "chat" });
  write("docs/微服务/chat.md", "# Backend chat");
  write("docs/微前端/chat.md", "# Frontend chat");
  const context = contextFor(root, "apps/backend/services/chat/internal/new/file.go");
  assert.deepEqual(context.routes, ["docs/微服务/chat.md"]);
  assert.deepEqual(contextFor(root, "frontend/chat").routes, ["docs/微前端/chat.md"]);
  assert.equal(context.owner, "backend/chat");
  assert.deepEqual(context.instructions, [
    "AGENTS.md",
    "apps/backend/AGENTS.md",
    "apps/backend/services/chat/AGENTS.md",
  ]);
  assert.equal(contextFor(root, "frontend/chat").owner, "frontend/chat");
  assert.throws(() => contextFor(root, "frontend/missing"), /Unknown target/);
  write("apps/backend/AGENTS.override.md", "  \n");
  assert.equal(contextFor(root, "backend/chat").instructions[1], "apps/backend/AGENTS.md");
  write("apps/backend/AGENTS.override.md", "# Local guidance");
  assert.equal(contextFor(root, "backend/chat").instructions[1], "apps/backend/AGENTS.override.md");
});

test("context rejects outside paths and symlink escapes without reading their contents", (t) => {
  const { root } = fixture(t);
  assert.throws(() => contextFor(root, "../outside"), /inside the repository/);
  symlinkSync(tmpdir(), join(root, "outside"));
  assert.throws(() => contextFor(root, "outside/new.ts"), /outside the repository/);
  symlinkSync(import.meta.filename, join(root, "AGENTS.md"));
  assert.throws(() => contextFor(root, "new.ts"), /outside the repository/);
});

test("workspace graph includes dev, optional and peer consumers and rejects illegal boundaries", (t) => {
  const { root, write } = fixture(t);
  write("apps/frontend/packages/base/package.json", { name: "@repo/base" });
  write("apps/frontend/packages/feature/package.json", {
    name: "@repo/feature",
    peerDependencies: { "@repo/base": "workspace:*" },
  });
  write("apps/frontend/apps/chat/package.json", { name: "chat", devDependencies: { "@repo/feature": "workspace:*" } });
  write("apps/frontend/apps/admin/package.json", {
    name: "admin",
    optionalDependencies: { "@repo/base": "workspace:*" },
  });
  let projects = discoverProjects(root);
  assert.deepEqual(graphErrors(projects), []);
  assert.deepEqual(consumersOf(projects, ["frontend/@repo/base"]), [
    "frontend/@repo/base",
    "frontend/@repo/feature",
    "frontend/admin",
    "frontend/chat",
  ]);
  write("apps/frontend/packages/base/package.json", {
    name: "@repo/base",
    dependencies: { chat: "workspace:*", missing: "workspace:*" },
  });
  projects = discoverProjects(root);
  const errors = graphErrors(projects).join("\n");
  assert.match(errors, /must not depend on deployable frontend\/chat/);
  assert.match(errors, /unresolved local dependency/);
  assert.match(errors, /Dependency cycle/);
});

test("workspace graph rejects duplicate package names across areas", (t) => {
  const { root, write } = fixture(t);
  write("apps/backend/libs/base/package.json", { name: "@repo/base" });
  write("apps/frontend/packages/base/package.json", { name: "@repo/base" });
  assert.match(graphErrors(discoverProjects(root)).join("\n"), /Duplicate package name: @repo\/base/);
});

test("context suggests ADRs linked to the owner without mixing siblings or history", (t) => {
  const { root, write } = fixture(t);
  write("packages/engine/package.json", { name: "@repo/engine" });
  write("docs/ADR/README.md", "[flow](flow.md)");
  write("docs/ADR/flow.md", "[owner](../../packages/engine/src/old.ts#step)");
  write("docs/ADR/other.md", "[other](../../packages/engine-ui/src/ui.ts)");
  write("docs/baselines/snapshot.md", "[owner](../../packages/engine)");
  write("docs/ADR/wire.md", "[spec](../../schemas/streaming/wire.md)");
  const context = contextFor(root, "packages/engine/src/new.ts");
  assert.ok(context.routes.includes("docs/ADR/README.md"));
  assert.deepEqual(context.decisions, ["docs/ADR/flow.md"]);
  assert.deepEqual(contextFor(root, "shared/engine").decisions, context.decisions);
  assert.deepEqual(contextFor(root, "schemas/streaming/wire.md").decisions, ["docs/ADR/wire.md"]);
});

test("context narrows ADRs to the file and closest module without importing stack or sibling topics", (t) => {
  const { root, write } = fixture(t);
  write("apps/backend/services/a/go.mod", "module example.com/a");
  write("apps/backend/AGENTS.md", "[inactive](../../docs/ADR/other.md)");
  write("apps/backend/AGENTS.override.md", "[stack](../../docs/ADR/stack.md)");
  write(
    "apps/backend/services/a/AGENTS.md",
    [
      "[topic](../../../../docs/ADR/topic.md#authority)",
      "[index](../../../../docs/ADR/README.md)",
      "[rules](../../../../docs/ADR/AGENTS.md)",
      "```md\n[example](../../../../docs/ADR/other.md)\n```",
    ].join("\n"),
  );
  write("docs/ADR/README.md", "# Index");
  write("docs/ADR/AGENTS.md", "# Rules");
  write("docs/ADR/other.md", "# Other");
  write("docs/ADR/stack.md", "[owner](../../apps/backend/services/a)");
  write("docs/ADR/topic.md", "# Authority");
  write("docs/ADR/broad.md", "[sibling](../../apps/backend/services/a/other.go)");
  write("docs/ADR/specific.md", "[input](../../apps/backend/services/a/internal/input.go)");
  for (const input of ["backend/a", "apps/backend/services/a/internal/new.go"]) {
    const result = contextFor(root, input);
    assert.deepEqual(result.decisions, ["docs/ADR/topic.md"]);
    assert.deepEqual(result.routes, ["docs/ADR/README.md"]);
  }
  const file = "apps/backend/services/a/internal/input.go";
  assert.deepEqual(contextFor(root, file).decisions, ["docs/ADR/specific.md", "docs/ADR/topic.md"]);
  write("apps/backend/services/a/internal/AGENTS.md", "[inner](../../../../../docs/ADR/other.md)");
  assert.deepEqual(contextFor(root, file).decisions, ["docs/ADR/specific.md", "docs/ADR/other.md"]);
  write("apps/backend/services/a/internal/AGENTS.override.md", "[local](../../../../../docs/ADR/specific.md)");
  assert.deepEqual(contextFor(root, file).decisions, ["docs/ADR/specific.md"]);
});

test("services and apps need local guidance, libraries can inherit and topics have one index entry", (t) => {
  const { root, write } = fixture(t);
  write("AGENTS.md", "# Root");
  write("packages/engine/package.json", { name: "@repo/engine" });
  write("apps/backend/services/a/go.mod", "module example.com/a");
  write("apps/backend/services/a/AGENTS.md", "  \n");
  write("apps/frontend/apps/a/package.json", { name: "a" });
  write("docs/ADR/topic.md", "# Topic");
  write("docs/ADR/README.md", "[flow](topic.md)\n[duplicate](./topic.md#topic)");
  const errors = checkRepository(root).join("\n");
  assert.match(errors, /services\/a.*AGENTS/);
  assert.match(errors, /apps\/a.*AGENTS/);
  assert.match(errors, /topic.md.*duplicate/);
  write("apps/backend/services/a/AGENTS.override.md", "# Local");
  write("apps/frontend/apps/a/AGENTS.md", "# Remote");
  write("docs/ADR/README.md", "[flow](topic.md)");
  assert.deepEqual(checkRepository(root), []);
});

test("service and remote scaffolds route new owners to current guidance", (t) => {
  const { root, write } = fixture(t);
  for (const [script, owner, entry] of [
    ["new-service", "backend", "src/main.py"],
    ["new-mfe", "frontend", "src/router/index.tsx"],
  ]) {
    const path = "scripts/" + script + ".sh";
    write(path);
    copyFileSync(path, join(root, path));
    const result = spawnSync("bash", [path, "reports"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const context = contextFor(root, owner + "/reports");
    assert.deepEqual(context.instructions, [context.path + "/AGENTS.md"]);
    assert.deepEqual(navigationErrors(root, context.instructions), []);
    rmSync(join(root, context.path, entry));
    assert.ok(navigationErrors(root, context.instructions).some((error) => error.includes(entry)));
  }
});

test("repository navigation checks plan filenames outside historical baselines", (t) => {
  const { root, write } = fixture(t);
  write("docs/baselines/snapshot.md", "[old](missing.md)");
  write("docs/deploy/rollout-plan.md", "[step](missing.md)");
  assert.deepEqual(checkRepository(root), ["docs/deploy/rollout-plan.md: broken link missing.md"]);
});

test("navigation validates local Markdown headings and ignores external URLs and fenced examples", (t) => {
  const { root, write } = fixture(t);
  write("docs/index.md", "# Here\n[rule](../AGENTS.md#core-runtime-核验) [web](https://example.com) [section](#here)");
  write("AGENTS.md", "## Core Runtime 核验\n```md\n[example](missing.md)\n```");
  assert.deepEqual(navigationErrors(root, ["docs/index.md", "AGENTS.md"]), []);
  write("AGENTS.md", "```md\n## Core Runtime 核验\n```");
  assert.match(navigationErrors(root, ["docs/index.md"])[0], /broken link .*#core-runtime-核验/);
  write("docs/index.md", "[rule](missing.md)");
  assert.match(navigationErrors(root, ["docs/index.md"])[0], /broken link missing.md/);
});

test("repository checks nested guidance, skill metadata and ADR registration", (t) => {
  const { root, write } = fixture(t);
  write("docs/ADR/README.md", "# Topics");
  write("docs/ADR/flow.md", "# Flow");
  write("packages/engine/src/AGENTS.override.md", "[spec](missing.md)");
  write("apps/backend/services/a/src/README.md", "[spec](gone.md)");
  write("node_modules/example/AGENTS.md", "[external](absent.md)");
  write(".agents/skills/example/SKILL.md", "---\nname: example\ndescription: ' '\n---\n# Example");
  let errors = checkRepository(root).join("\n");
  assert.match(errors, /flow.md.*not indexed/);
  assert.match(errors, /AGENTS.override.md.*missing.md/);
  assert.match(errors, /README.md.*gone.md/);
  write("apps/backend/services/a/src/README.md", "# Current");
  assert.match(errors, /example\/SKILL.md.*description/);
  write("docs/ADR/README.md", "[flow](flow.md)");
  write("packages/engine/src/AGENTS.override.md", "# Valid");
  const skill = (name) => `---\nname: ${name}\ndescription: >\n  Do useful work\n---\n# Steps`;
  write(".agents/skills/example/SKILL.md", skill("example"));
  assert.deepEqual(checkRepository(root), []);
  write(".agents/skills/other/SKILL.md", skill("example"));
  write(".agents/skills/skill-creator/SKILL.md", skill("skill-creator"));
  write(".agents/skills/bad/SKILL.md", "---\nname: [\n---");
  write(".agents/skills/no-name/SKILL.md", "---\ndescription: Test\n---\n# Example");
  write(".agents/skills/missing/readme.md", "no entry");
  errors = checkRepository(root).join("\n");
  assert.match(errors, /duplicate skill.*example/);
  assert.match(errors, /other\/SKILL.md.*directory/);
  assert.match(errors, /skill-creator.*built-in/);
  assert.match(errors, /bad\/SKILL.md.*YAML/);
  assert.match(errors, /no-name\/SKILL.md.*name/);
  assert.match(errors, /missing\/SKILL.md/);
});

test("public CLI emits parseable JSON and nonzero status for invalid input", () => {
  const result = spawnSync(process.execPath, ["scripts/repo.mjs", "context", "scripts/repo.mjs", "--json"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).instructions.includes("scripts/AGENTS.md"));
  const invalid = spawnSync(process.execPath, ["scripts/repo.mjs", "context", "backend/absent"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
});

test("native and service hosts resolve a shared infrastructure package across stacks", (t) => {
  const { root, write } = fixture(t);
  write("packages/runtime-core/package.json", { name: "@repo/runtime-core" });
  write("apps/backend/services/runtime/package.json", {
    name: "runtime",
    dependencies: { "@repo/runtime-core": "workspace:*" },
  });
  write("packages/runtime-local/package.json", {
    name: "@repo/runtime-local",
    dependencies: { "@repo/runtime-core": "workspace:*" },
  });
  for (const name of ["cli", "desktop"])
    write("apps/" + name + "/package.json", {
      name,
      dependencies: { "@repo/runtime-local": "workspace:*" },
    });
  const projects = discoverProjects(root);
  assert.deepEqual(graphErrors(projects), []);
  assert.deepEqual(consumersOf(projects, ["shared/runtime-core"]), [
    "backend/runtime",
    "client/cli",
    "client/desktop",
    "shared/runtime-core",
    "shared/runtime-local",
  ]);
});

test("the two hosts share product and plugin assembly without reversing kernel or device dependencies", () => {
  const projects = discoverProjects(process.cwd());
  const direct = (id) =>
    projects
      .filter((p) => p.dependencies.includes(id))
      .map((p) => p.id)
      .sort();
  const hosts = ["backend/runtime", "shared/runtime-local"];
  assert.deepEqual(direct("shared/agent-product"), hosts);
  assert.deepEqual(direct("shared/agent-plugins"), [...hosts, "shared/agent-product"].sort());
  assert.deepEqual(direct("shared/runtime-core"), [...hosts, "shared/agent-plugins", "shared/agent-product"].sort());
  const plugins = JSON.parse(readFileSync("packages/agent-plugins/package.json", "utf8"));
  const local = JSON.parse(readFileSync("packages/runtime-local/package.json", "utf8"));
  for (const name of ["browser", "desktop"]) {
    assert.ok(!projects.some((p) => p.id === "shared/" + name));
    const directory = join("packages/agent-plugins/plugins", name);
    assert.equal(existsSync(join(directory, "package.json")), false);
    assert.equal(plugins.exports["./" + name], "./plugins/" + name + "/index.ts");
    assert.ok(existsSync(join(directory, "index.ts")));
    assert.ok(local.devDependencies["agent-" + name]);
    assert.equal(plugins.dependencies["agent-" + name], undefined);
  }
  assert.deepEqual(direct("shared/runtime-local"), ["client/cli", "client/desktop"]);
});

test("schema context routes a new RPC and design-first HTTP contract to their maintainers", () => {
  const root = process.cwd();
  const rpc = contextFor(root, "schemas/proto/storage/v1/new.proto");
  assert.equal(rpc.owner, "backend/storage");
  assert.deepEqual(rpc.instructions, ["AGENTS.md", "schemas/AGENTS.md"]);
  assert.ok(rpc.routes.includes("apps/backend/services/storage/AGENTS.md"));
  assert.ok(rpc.decisions.includes("docs/ADR/files-and-assets.md"));
  assert.ok(rpc.consumers.includes("backend/runtime"));
  assert.ok(!rpc.consumers.includes("backend/gateway"));
  assert.equal(rpc.commands.generate, "just gen-proto");
  const admin = contextFor(root, "schemas/openapi/admin-server.json");
  assert.equal(admin.owner, "backend/admin");
  assert.equal(admin.source, admin.path);
  assert.ok(admin.consumers.includes("frontend/@repo/api"));
  assert.ok(
    contextFor(root, "schemas/openapi/runtime-sandbox.json").generated.some((p) => p.endsWith("/runtime-sandbox.ts")),
  );
});
