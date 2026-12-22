import assert from "node:assert/strict";
import test from "node:test";

import { getSandboxSettings } from "./sandbox.js";
import { parseServerSettings } from "./server.js";

const strong = (value: string) => value.repeat(32);
const database = {
  ENVIRONMENT: "production",
  POSTGRES_HOST: "postgres",
  POSTGRES_PASSWORD: strong("p"),
};

test("each process parses only its own configuration contract", () => {
  const server = parseServerSettings({
    ...database,
    REDIS_HOST: "redis",
    INTERNAL_API_TOKEN: strong("s"),
    INTERNAL_SERVICE_TOKENS: JSON.stringify({ chat: strong("c"), canvas: strong("v") }),
    TOOL_APPROVAL_SECRET: strong("a"),
    CHAT_RPC_TARGET: "chat:9009",
    WORKFLOW_POSTGRES_WORKER_CONCURRENCY: "not-a-number",
    SANDBOX_BACKEND: "not-a-backend",
  });
  const sandbox = getSandboxSettings({
    ENVIRONMENT: "production",
    INTERNAL_SERVICE_TOKENS: JSON.stringify({ runtime: strong("r") }),
    SANDBOX_BACKEND: "kubernetes",
    SANDBOX_RUNTIME: "runsc",
    SANDBOX_EGRESS_GATEWAY_URL: "http://sandbox-proxy:3128",
    SANDBOX_EGRESS_AUTH_SECRET: strong("e"),
    POSTGRES_HOST: "invalid-for-runtime",
    EXA_API_KEY: "must-not-be-read",
  });

  assert.equal(server.productTokens.chat, strong("c"));
  assert.equal(server.chatRpcTarget, "chat:9009");
  assert.equal(parseServerSettings({ ENVIRONMENT: "development" }).chatRpcTarget, "localhost:9009");
  assert.equal(server.knowledgeServiceUrl, "http://localhost:8010");
  assert.equal(server.canvasServiceUrl, "http://localhost:8012");
  assert.equal("internalServiceTokens" in server, false);
  assert.equal(sandbox.backend, "kubernetes");
  assert.equal("postgresHost" in sandbox, false);
});

test("invalid numeric configuration fails instead of silently selecting a default", () => {
  const server = {
    ...database,
    REDIS_HOST: "redis",
    INTERNAL_API_TOKEN: strong("s"),
    INTERNAL_SERVICE_TOKENS: JSON.stringify({ chat: strong("c"), canvas: strong("v") }),
    TOOL_APPROVAL_SECRET: strong("a"),
  };
  assert.throws(() => parseServerSettings({ ...server, PORT: "not-a-port" }), /PORT must be a positive integer/);
  assert.throws(() => parseServerSettings({ ...server, REDIS_DB: "-1" }), /REDIS_DB must be a non-negative integer/);
  assert.throws(
    () => parseServerSettings({ ...server, CANVAS_SERVICE_URL: "file:///tmp/canvas" }),
    /CANVAS_SERVICE_URL must be an absolute HTTP URL/,
  );
});

test("Runtime accepts either product alone and rejects absent, unknown, weak or reused credentials", () => {
  const parse = (tokens: unknown) =>
    parseServerSettings({
      ...database,
      REDIS_HOST: "redis",
      INTERNAL_API_TOKEN: strong("s"),
      TOOL_APPROVAL_SECRET: strong("a"),
      INTERNAL_SERVICE_TOKENS: JSON.stringify(tokens),
    });
  for (const product of ["chat", "canvas"] as const) {
    const tokens = { [product]: strong("p") };
    assert.deepEqual(parse(tokens).productTokens, tokens);
  }
  for (const invalid of [
    {},
    [],
    null,
    { chat: "" },
    { canvas: "weak" },
    { other: strong("p") },
    { chat: strong("p"), canvas: strong("p") },
  ]) {
    assert.throws(() => parse(invalid), /INTERNAL_SERVICE_TOKENS/);
  }
});

test("inspection publication is optional, requires a complete binding and never configures the sandbox", () => {
  const env = {
    ENVIRONMENT: "development",
    RUNTIME_I18N_SESSION_ID: "inspection",
    RUNTIME_I18N_APP_ID: "cli_test",
    RUNTIME_I18N_APP_SECRET: "private-test-value",
  };
  assert.equal(parseServerSettings({ ENVIRONMENT: "development" }).inspectionReport, undefined);
  const staged = { ...env, RUNTIME_I18N_SESSION_ID: "" };
  assert.equal(parseServerSettings(staged).inspectionReport, undefined);
  assert.throws(() => parseServerSettings({ ...staged, RUNTIME_I18N_APP_ID: "" }), /credentials/);
  assert.throws(() => parseServerSettings({ ...env, RUNTIME_I18N_APP_SECRET: "" }), /credentials/);
  assert.deepEqual(parseServerSettings(env).inspectionReport, {
    sessionId: "inspection",
    appId: "cli_test",
    appSecret: "private-test-value",
  });
  assert.doesNotMatch(JSON.stringify(getSandboxSettings(env)), /private-test-value|cli_test/);
});
