import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "service-identities-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  cpSync(resolve("scripts/sync-dev-service-identities.py"), join(root, "scripts/sync-dev-service-identities.py"));
  for (const service of [
    "admin",
    "ai-gateway",
    "canvas",
    "chat",
    "gateway",
    "knowledge",
    "runtime",
    "tools",
    "storage",
  ]) {
    const dir = join(root, "apps/backend/services", service);
    mkdirSync(dir, { recursive: true });
    cpSync(resolve("apps/backend/services", service, ".env.example"), join(dir, ".env.example"));
    cpSync(join(dir, ".env.example"), join(dir, ".env"));
  }
  const sandbox = join(root, "apps/backend/services/runtime/.env.sandbox");
  cpSync(resolve("apps/backend/services/runtime/.env.sandbox.example"), sandbox + ".example");
  cpSync(sandbox + ".example", sandbox);
  const env = (service) => join(root, "apps/backend/services", service, ".env");
  const set = (service, key, value) => {
    const path = env(service);
    const lines = readFileSync(path, "utf8").split("\n");
    writeFileSync(path, lines.map((line) => (line.startsWith(`${key}=`) ? `${key}=${value}` : line)).join("\n"));
  };
  const run = (...args) =>
    spawnSync("python3", [join(root, "scripts/sync-dev-service-identities.py"), ...args], { encoding: "utf8" });
  return { env, set, run };
}

test("each HTTP streaming identity passes validation", (t) => {
  const { run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("synchronizing callers leaves provider and search settings with their owners", (t) => {
  const { env, run } = fixture(t);
  for (const [service, entry] of [
    ["admin", "ARK_API_KEY=unrelated-admin-setting"],
    ["runtime", "EXA_API_KEY=unrelated-runtime-setting"],
  ]) {
    writeFileSync(env(service), readFileSync(env(service), "utf8") + "\n" + entry + "\n");
  }
  const owners = ["admin", "runtime", "ai-gateway", "tools"];
  const snapshot = () => owners.map((service) => readFileSync(env(service), "utf8"));
  const before = snapshot();
  const result = run("--fix");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(snapshot(), before);
});

test("invalid caller tokens cannot be propagated by --fix", (t) => {
  const { env, set, run } = fixture(t);
  for (const token of ["", "dev-internal-token", "dev-chat-internal-token", "another-caller"]) {
    set("chat", "INTERNAL_API_TOKEN", token === "another-caller" ? token : "dev-chat-internal-token");
    set("runtime", "INTERNAL_API_TOKEN", token);
    const snapshot = () => ["runtime", "tools", "chat"].map((service) => readFileSync(env(service), "utf8"));
    const before = snapshot();
    const result = run("--fix");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /INTERNAL_API_TOKEN/);
    assert.deepEqual(snapshot(), before);
  }
});

test("custom Chat credential must match Runtime's inbound map", (t) => {
  const { env, set, run } = fixture(t);
  set("chat", "INTERNAL_API_TOKEN", "custom-chat-token");
  const before = readFileSync(env("runtime"), "utf8");
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(env("runtime"), "utf8"), before);
  const fixed = run("--fix");
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.match(readFileSync(env("chat"), "utf8"), /INTERNAL_API_TOKEN=custom-chat-token/);
  assert.match(
    readFileSync(env("runtime"), "utf8"),
    /INTERNAL_SERVICE_TOKENS=\{"chat":"custom-chat-token","canvas":"dev-canvas-internal-token"\}/,
  );
});

test("custom caller credentials pass when every receiver map agrees", (t) => {
  const { env, set, run } = fixture(t);
  const tokens = {
    admin: "custom-admin-token",
    canvas: "custom-canvas-token",
    chat: "custom-chat-token",
    gateway: "custom-gateway-token",
    knowledge: "custom-knowledge-token",
    runtime: "custom-runtime-token",
    tools: "custom-tools-token",
  };
  for (const [service, token] of Object.entries(tokens)) set(service, "INTERNAL_API_TOKEN", token);
  set(
    "ai-gateway",
    "INTERNAL_SERVICE_TOKENS",
    JSON.stringify({
      admin: tokens.admin,
      canvas: tokens.canvas,
      chat: tokens.chat,
      gateway: tokens.gateway,
      knowledge: tokens.knowledge,
      tools: tokens.tools,
    }),
  );
  set("admin", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ canvas: tokens.canvas, chat: tokens.chat }));
  set("admin", "KNOWLEDGE_INTERNAL_API_TOKEN", tokens.knowledge);
  set("canvas", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("chat", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("knowledge", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("runtime", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ chat: tokens.chat, canvas: tokens.canvas }));
  set(
    "storage",
    "INTERNAL_SERVICE_TOKENS",
    JSON.stringify({
      admin: tokens.admin,
      canvas: tokens.canvas,
      knowledge: tokens.knowledge,
      tools: tokens.tools,
      runtime: tokens.runtime,
    }),
  );
  set("tools", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime, gateway: tokens.gateway }));
  const sandbox = env("runtime") + ".sandbox";
  writeFileSync(sandbox, readFileSync(sandbox, "utf8").replace("dev-runtime-internal-token", tokens.runtime));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("Procfile does not override credentials loaded from service env files", () => {
  const procfile = readFileSync("Procfile.dev", "utf8");
  assert.doesNotMatch(procfile, /INTERNAL_API_TOKEN=/);
  assert.doesNotMatch(procfile, /INTERNAL_SERVICE_TOKENS=/);
});

test("Runtime sandbox accepts only the Runtime role credential", (t) => {
  const { env, run } = fixture(t);
  const path = `${env("runtime")}.sandbox`;
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      /^INTERNAL_SERVICE_TOKENS=.*$/m,
      'INTERNAL_SERVICE_TOKENS={"chat":"dev-chat-internal-token"}',
    ),
  );
  assert.notEqual(run().status, 0);
  const fixed = run("--fix");
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.match(readFileSync(path, "utf8"), /INTERNAL_SERVICE_TOKENS=\{"runtime":"dev-runtime-internal-token"\}/);
  assert.equal(run().status, 0);
});

test("Knowledge grant key rotation reaches Admin without granting it inbound RPC access", (t) => {
  const { env, set, run } = fixture(t);
  set("knowledge", "INTERNAL_API_TOKEN", "rotated-knowledge");
  assert.notEqual(run().status, 0);
  assert.equal(run("--fix").status, 0);
  const admin = readFileSync(env("admin"), "utf8");
  assert.match(admin, /^KNOWLEDGE_INTERNAL_API_TOKEN=rotated-knowledge$/m);
  assert.doesNotMatch(admin, /^INTERNAL_SERVICE_TOKENS=.*knowledge/m);
  assert.equal(run().status, 0);
});
