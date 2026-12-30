import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeCli, readBuiltin, readPlugin } from "@repo/agent-plugins/package";

import mcpSchema from "../third-party/agent-plugins/mcp.schema.json" with { type: "json" };
import pluginSchema from "../third-party/agent-plugins/plugin.schema.json" with { type: "json" };
import { shellClis } from "./cli.js";
import { definePlugin } from "./extension.js";

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "portable-plugins-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t: TestContext, name = "3d.notes") {
  const directory = temporary(t);
  const root = join(directory, name);
  mkdirSync(root);
  const manifest = (fields = {}) =>
    writeFileSync(join(root, "plugin.json"), JSON.stringify({ $schema: pluginSchema.$id, name, ...fields }));
  const skill = (id: string, extra = "") => {
    const folder = join(root, "skills", id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), `---\nname: ${id}\ndescription: Review notes\n${extra}---\nRead them.\n`);
    return folder;
  };
  const mcp = (mcpServers: object, $schema = mcpSchema.$id) =>
    writeFileSync(join(root, "mcp.json"), JSON.stringify({ $schema, mcpServers }));
  manifest();
  return { root, manifest, skill, mcp, bundle: () => readBuiltin(name, directory) };
}

test("a portable manifest needs only its name and schema, and discovers only direct SKILL.md entries", (t) => {
  const { root, skill, bundle } = fixture(t);
  skill("notes", "license: MIT\ncompatibility: Offline\nmetadata:\n  author: editor\nallowed-tools: Bash\n");
  skill("more/nested");
  writeFileSync(join(root, "skills", "README.md"), "Not a skill.");
  writeFileSync(join(root, "hooks.json"), "Unsupported components are not read.");
  const plugin = readPlugin(root);
  assert.deepEqual(plugin.manifest, { $schema: pluginSchema.$id, name: "3d.notes" });
  assert.deepEqual(
    plugin.skills.map((entry) => entry.name),
    ["notes"],
  );
  assert.deepEqual(plugin.mcpServers, {});
  assert.throws(bundle, /version/i);
});

test("portable metadata, unknown fields and other clients' extensions cannot change the approved release", (t) => {
  const { root, manifest, skill, bundle } = fixture(t);
  const fields = { version: "release-2026-07", description: "Notes", displayName: "Review" };
  skill("notes");
  manifest(fields);
  const original = definePlugin(bundle());
  assert.equal(original.manifest.id, "3d.notes@builtin");
  assert.equal(original.manifest.displayName, "Review");
  manifest({
    ...fields,
    author: { name: "Editor", email: "editor@example.org" },
    homepage: "https://example.org",
    keywords: ["notes"],
    license: "MIT",
    repository: "repo",
    privacyPolicyUrl: "https://example.org/privacy",
    termsOfServiceUrl: "https://example.org/terms",
    extensions: { "com.example": { clis: [{ bin: "unapproved" }] } },
    skills: "./somewhere-else",
    command: "unapproved",
  });
  const parsed = readPlugin(root);
  assert.equal(parsed.manifest.license, "MIT");
  assert.ok(!("skills" in parsed.manifest));
  assert.deepEqual(
    parsed.warnings.map((warning) => warning.split(" ").at(-1)),
    ["skills", "command"],
  );
  const plugin = definePlugin(bundle());
  assert.deepEqual(plugin.manifest, original.manifest);
  assert.deepEqual(plugin.inventory.clis, []);
  manifest({ ...fields, displayName: "   " });
  assert.equal(bundle().displayName, "3d.notes");
  for (const invalid of [
    { author: { nickname: "x" } },
    { displayName: 1 },
    { keywords: [null] },
    { extensions: { "other.client": [] } },
    { name: "bad..name" },
    { name: "x".repeat(65) },
    { $schema: "https://example.org/plugin.schema.json" },
  ]) {
    manifest({ ...fields, ...invalid });
    assert.throws(() => readPlugin(root), /plugin.json/);
  }
});

test("a malformed component cannot hide valid peers or silently weaken a bundled release", (t) => {
  const { root, manifest, mcp, skill, bundle } = fixture(t);
  manifest({ version: "1.0.0", description: "Notes" });
  const good = { type: "stdio", command: "review", extensions: { "org.editor": { color: "blue" } } };
  skill("notes");
  skill("bad", "compatibility: " + "x".repeat(501) + "\n");
  mcp({ good, invalid: { type: "stdio", command: "" }, forged: { ...good, extensions: 5 } });
  const partial = readPlugin(root);
  assert.deepEqual(
    partial.skills.map((item) => item.name),
    ["notes"],
  );
  assert.deepEqual(partial.mcpServers, { good });
  assert.equal(partial.errors.length, 3);
  assert.throws(bundle);
  mcp({ good }, "https://example.org/mcp.schema.json");
  const mismatched = readPlugin(root);
  assert.deepEqual(mismatched.mcpServers, {});
  assert.equal(mismatched.skills.length, 1);
  assert.throws(bundle);
});

test("only safe remote URLs are portable and another namespace can never grant execution", (t) => {
  const { root, manifest, mcp, bundle } = fixture(t);
  manifest({ version: "1.0.0", description: "Notes" });
  const remote = (url: string) => ({ type: "streamable-http", url });
  mcp({
    hosted: remote("https://docs.example/mcp"),
    local: remote("http://127.0.0.1/mcp"),
    ipv6: remote("http://[::1]/mcp"),
    plain: remote("http://docs.example/mcp"),
    auth: remote("https://user@example.org/mcp"),
    fragment: remote("https://example.org/mcp#tab"),
    confused: remote("http://localhost.example/mcp"),
    bad: remote("file:///mcp"),
    duplicate: { ...remote("https://example.org/mcp"), headers: { "X-Note": "a", "x-note": "b" } },
  });
  assert.deepEqual(Object.keys(readPlugin(root).mcpServers), ["hosted", "local", "ipv6"]);
  mcp({ hosted: { ...remote("https://docs.example/mcp"), extensions: { "org.editor": { tools: [{}] } } } });
  assert.throws(bundle, /Missing HTTP MCP contract/);
  for (const change of [{ env: {} }, { cwd: "./data" }, { command: "tool --unsafe" }, { command: "../tool" }]) {
    mcp({ sample: { type: "stdio", command: "tool", ...change } });
    assert.throws(bundle);
  }
});

test("a plugin directory, skill and references may not point at files outside the package", (t) => {
  const { root, skill } = fixture(t);
  const link = join(temporary(t), "linked");
  symlinkSync(root, link);
  assert.throws(() => readPlugin(link), /Invalid plugin component/);
  assert.throws(() => readPlugin(link + "/"), /Invalid plugin component/);
  const dir = skill("notes");
  symlinkSync(tmpdir(), join(dir, "references"));
  symlinkSync(tmpdir(), join(root, "skills", "other"));
  const result = readPlugin(root);
  assert.deepEqual(result.skills, []);
  assert.equal(result.errors.length, 2);
});

test("portable discovery isolates invalid stdio paths and keeps opaque arguments", (t) => {
  const { root, mcp } = fixture(t);
  symlinkSync(tmpdir(), join(root, "escape"));
  const valid = { type: "stdio", command: "serve", args: ["../opaque"], cwd: "./" };
  mcp({
    valid,
    escape: { ...valid, cwd: "./../" },
    outside: { ...valid, cwd: `\${PLUGIN_DATA}/../outside` },
    link: { ...valid, command: "./escape/server" },
    directory: { ...valid, cwd: `\${PLUGIN_ROOT}/escape` },
  });
  const plugin = readPlugin(root);
  assert.deepEqual(plugin.mcpServers, { valid });
  assert.equal(plugin.errors.length, 4);
});

test("shared CLI releases are staged once without publishing MCP launchers or conflicting binaries", () => {
  const cli = readBuiltin("doubaowork-i18n").clis![0]!;
  const plugin = { clis: [cli] };
  assert.deepEqual(shellClis(readBuiltin("browser"), plugin, plugin), [cli]);
  for (const change of [{ identifier: "other" }, { version: "1.0.0" }])
    assert.throws(() => shellClis(plugin, { clis: [{ ...cli, ...change }] }), /Conflicting/);
  for (const change of [{ identifier: "file:../package" }, { version: "^1" }, { bin: "../bin" }])
    assert.throws(() => shellClis({ clis: [{ ...cli, ...change }] }), /Invalid/);
});

test("CLI staging only accepts pinned binaries from the reviewed installation", () => {
  const cli = readBuiltin("doubaowork-i18n").clis![0]!;
  assert.throws(() => nativeCli({ ...cli, version: "0.0.0" }), /Unexpected CLI/);
  assert.throws(() => nativeCli({ ...cli, bin: "../lark-cli" }), /Unexpected CLI/);
  assert.throws(() => nativeCli({ ...cli, identifier: "@example/unknown" }), /Missing bundled CLI/);
});

test("the distributed files alone produce the five approved packages without any native source", (t) => {
  const directory = temporary(t);
  for (const name of ["browser", "desktop", "doubaowork-i18n", "knowledge", "canvas"]) {
    const source = fileURLToPath(new URL("../plugins/" + name + "/", import.meta.url));
    const root = join(directory, name);
    cpSync(source, root, {
      recursive: true,
      filter: (path) => {
        const first = path.slice(source.length).split("/")[0]!;
        return ["", "plugin.json", "mcp.json", "skills"].includes(first);
      },
    });
    const portable = readPlugin(root);
    assert.deepEqual(portable.errors, []);
    assert.deepEqual(portable.warnings, []);
    assert.ok(portable.manifest.displayName);
    assert.deepEqual(readBuiltin(name, directory), readBuiltin(name));
  }
});
