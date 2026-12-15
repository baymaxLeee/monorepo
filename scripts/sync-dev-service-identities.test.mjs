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

test("the remaining HTTP streaming identity passes validation", (t) => {
  const { run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("fix creates AI Gateway env and transfers the retired Admin Ark credential", (t) => {
  const { env, run } = fixture(t);
  rmSync(env("ai-gateway"));
  writeFileSync(
    env("admin"),
    `${readFileSync(env("admin"), "utf8")}ARK_API_KEY=ark-local-secret\nSTORAGE_SERVICE_URL=http://localhost:8013\n`,
  );
  const result = run("--fix");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const gateway = readFileSync(env("ai-gateway"), "utf8");
  const admin = readFileSync(env("admin"), "utf8");
  assert.match(gateway, /^ARK_API_KEY=ark-local-secret$/m);
  assert.match(admin, /^AI_GATEWAY_RPC_TARGET=localhost:9017$/m);
  assert.match(admin, /^STORAGE_RPC_TARGET=localhost:9013$/m);
  assert.doesNotMatch(admin, /^ARK_API_KEY=/m);
  assert.doesNotMatch(admin, /^STORAGE_SERVICE_URL=/m);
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
  assert.match(readFileSync(env("runtime"), "utf8"), /INTERNAL_SERVICE_TOKENS=\{"chat":"custom-chat-token"\}/);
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
  set("canvas", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("chat", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("knowledge", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime }));
  set("runtime", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ chat: tokens.chat }));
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
  for (const role of ["sandbox"]) {
    set("tools", "INTERNAL_SERVICE_TOKENS", JSON.stringify({ runtime: tokens.runtime, gateway: tokens.gateway }));
    writeFileSync(
      `${env("runtime")}.${role}`,
      `ENVIRONMENT=development\nINTERNAL_SERVICE_TOKENS={"runtime":"custom-runtime-token"}\n`,
    );
  }
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("Procfile does not override credentials loaded from service env files", () => {
  const procfile = readFileSync("Procfile.dev", "utf8");
  assert.doesNotMatch(procfile, /INTERNAL_API_TOKEN=/);
  assert.doesNotMatch(procfile, /INTERNAL_SERVICE_TOKENS=/);
});

test("known system MCP receiver drift is repaired while preserving caller credentials", (t) => {
  const { env, set, run } = fixture(t);
  set("runtime", "INTERNAL_API_TOKEN", "dev-chat-internal-token");
  for (const service of ["canvas", "knowledge"]) {
    set(service, "INTERNAL_SERVICE_TOKENS", '{"runtime":"dev-chat-internal-token"}');
  }
  assert.notEqual(run().status, 0);
  const fixed = run("--fix");
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  for (const service of ["canvas", "knowledge"]) {
    assert.match(
      readFileSync(env(service), "utf8"),
      /INTERNAL_SERVICE_TOKENS=\{"runtime":"dev-runtime-internal-token"\}/,
    );
  }
});

for (const role of ["sandbox"]) {
  test(`Runtime ${role} accepts only the Runtime role credential`, (t) => {
    const { env, run } = fixture(t);
    const path = `${env("runtime")}.${role}`;
    writeFileSync(path, 'ENVIRONMENT=development\nINTERNAL_SERVICE_TOKENS={"chat":"dev-chat-internal-token"}\n');
    assert.notEqual(run().status, 0);
    writeFileSync(path, 'ENVIRONMENT=development\nINTERNAL_SERVICE_TOKENS={"runtime":"dev-runtime-internal-token"}\n');
    assert.equal(run().status, 0);
  });
}
