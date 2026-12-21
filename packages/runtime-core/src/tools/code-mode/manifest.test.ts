import assert from "node:assert/strict";
import test from "node:test";

import { CodeModeDetachedBridgeRequestError, CodeModeTimeoutError } from "@ai-sdk/code-mode";
import { asSchema } from "ai";

import { toolMetadataForInput, toolPolicyFromMetadata } from "../core/manifest.js";
import { codeModeFailure, createCodeModeManifest } from "./manifest.js";
import type { CodeModeScope } from "./program.js";

function issue(error: unknown) {
  assert.ok(error && typeof error === "object");
  return error as { code?: string; message?: string; retryable?: boolean; source?: string };
}

void test("Code Mode timeout and detached-call failures provide corrective actions", () => {
  const timeout = issue(codeModeFailure(new CodeModeTimeoutError(30_000)));
  assert.equal(timeout.code, "CODE_MODE_TIMEOUT");
  assert.equal(timeout.source, "code-mode");
  assert.equal(timeout.retryable, false);
  assert.match(timeout.message ?? "", /Promise\.all/);
  assert.match(timeout.message ?? "", /split discovery and document reading/i);

  const detached = issue(new CodeModeDetachedBridgeRequestError("Detached request", {}));
  const guidedDetached = issue(codeModeFailure(detached));
  assert.equal(guidedDetached.code, "CODE_MODE_DETACHED_BRIDGE_REQUEST");
  assert.match(guidedDetached.message ?? "", /Await every tool call/i);
});

test("approval, option validation and execution select the same frozen program scope", async () => {
  function program(id: string, key: string): CodeModeScope {
    return {
      pluginId: id,
      digest: id + "-digest",
      timeoutMs: 10000,
      guide: "Use " + key,
      optionsSchema: { type: "object", properties: { [key]: { type: "boolean" } }, additionalProperties: false },
      async withTools(settings) {
        return { id, settings };
      },
    };
  }
  const first = program("alpha", "fast");
  const second = program("beta", "quiet");
  const manifest = createCodeModeManifest([], [first, second]);
  const input = { plugin: "beta", js: "return true", options: { quiet: true } };
  for (const definition of [manifest.tool!.inputSchema, manifest.discoveredInputSchema!]) {
    const schema = asSchema(definition);
    assert.equal((await schema.validate!(input)).success, true);
    for (const invalid of [
      { ...input, plugin: "alpha" },
      { ...input, plugin: "inactive" },
      { js: input.js, options: input.options },
    ]) {
      assert.equal((await schema.validate!(invalid)).success, false);
    }
  }
  const authority = (value: object) => toolPolicyFromMetadata(toolMetadataForInput(manifest.tool, value));
  assert.equal(authority({ js: input.js })?.effect, "read");
  assert.equal(authority({ ...input, plugin: "inactive" }), null);
  assert.equal(authority(input)?.effect, "unknown");
  assert.equal(authority(input)?.source, "extension");
  assert.deepEqual(authority(input)?.pluginApprovalKey, { digest: "beta-digest", session: false });
  Object.assign(second, { withTools: first.withTools, digest: "replaced" });
  const output = await manifest.tool!.execute!(input as never, {
    toolCallId: "scope",
    context: undefined,
    messages: [],
  });
  assert.deepEqual(output, { ok: true, status: "completed", data: { id: "beta", settings: { quiet: true } } });
});
