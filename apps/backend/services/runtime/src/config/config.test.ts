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
    INTERNAL_SERVICE_TOKENS: JSON.stringify({ chat: strong("c") }),
    TOOL_APPROVAL_SECRET: strong("a"),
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

  assert.equal(server.chatCallerToken, strong("c"));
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
    INTERNAL_SERVICE_TOKENS: JSON.stringify({ chat: strong("c") }),
    TOOL_APPROVAL_SECRET: strong("a"),
  };
  assert.throws(() => parseServerSettings({ ...server, PORT: "not-a-port" }), /PORT must be a positive integer/);
  assert.throws(() => parseServerSettings({ ...server, REDIS_DB: "-1" }), /REDIS_DB must be a non-negative integer/);
  assert.throws(
    () => parseServerSettings({ ...server, CANVAS_SERVICE_URL: "file:///tmp/canvas" }),
    /CANVAS_SERVICE_URL must be an absolute HTTP URL/,
  );
});
