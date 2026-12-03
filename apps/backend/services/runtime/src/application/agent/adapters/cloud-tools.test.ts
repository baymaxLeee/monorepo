import assert from "node:assert/strict";
import test from "node:test";

import { asSchema } from "@ai-sdk/provider-utils";
import {
  canonicalDigest,
  claimEffect,
  emptySessionView,
  executionPermit,
  fact,
  foldLine,
  planExecution,
  toCommitLine,
  transition,
  type ExecutionPermit,
} from "@repo/agent-runtime";
import type { Tool, ToolExecutionOptions } from "ai";

import { CLOUD_EXECUTION_ENVIRONMENT, createCloudToolAdapters } from "./cloud-tools.js";

function executable(runtime: Awaited<ReturnType<typeof createCloudToolAdapters>>, name: string) {
  const definition = runtime.manifests.find((manifest) => manifest.name === name)?.tool as
    | Tool<unknown, unknown>
    | undefined;
  assert.ok(definition?.execute);
  return (input: unknown, options: ToolExecutionOptions<unknown>) => definition.execute!(input, options);
}

function staticDescription(definition: { description?: unknown } | undefined): string {
  const description = definition?.description;
  if (typeof description !== "string") assert.fail("expected a static tool description");
  return description;
}

const options = { toolCallId: "runtime-test", messages: [], context: undefined };

async function durableCloudPermit(
  runtime: Awaited<ReturnType<typeof createCloudToolAdapters>>,
  input: { command: string },
): Promise<ExecutionPermit> {
  const view = emptySessionView();
  const apply = (change: ReturnType<typeof transition>) =>
    foldLine(view, toCommitLine(change, "2026-12-03T00:00:00.000Z"), view.position);
  apply(
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("call.requested", {
        callId: "runtime-test",
        capability: { kind: "tool", name: "bash" },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input,
        inputDigest: canonicalDigest(input),
        ordinal: 0,
        owner: { modelRunId: "model" },
      }),
    ]),
  );
  const atomic = await runtime.executor.planCall(view, "runtime-test", [], "policy");
  assert.equal(atomic.decision.type, "allow");
  const plan = {
    action: atomic.action,
    authority: atomic.authority,
    callId: "runtime-test",
    policyRevision: "policy",
    sandboxDenial: atomic.sandboxDenial,
    sandboxProfile: "workspace",
    workspaceGeneration: "generation",
  } as const;
  apply(planExecution(view, { attemptId: "attempt", decision: atomic.decision, plan, turnAttemptEpoch: 1 }));
  const claim = claimEffect(view, {
    effectId: "effect",
    attemptId: "attempt",
    callId: plan.callId,
    operationId: plan.callId,
    effectClass: "write",
    effectInput: input,
  });
  assert.equal(claim.type, "claimed");
  apply(claim.transition);
  return executionPermit(view, plan, "attempt", "effect");
}

test("cloud artifact schema has a strict-provider-compatible object root", async () => {
  const runtime = await createCloudToolAdapters();
  const definition = runtime.manifests.find((entry) => entry.name === "upload_artifacts")!.tool;
  assert.ok(definition && definition.inputSchema);
  const schema = await asSchema(definition.inputSchema).jsonSchema;
  assert.equal(schema.type, "object");
  assert.equal(schema.oneOf, undefined);
  assert.equal(schema.anyOf, undefined);
});

test("cloud adapters expose only cloud workspace capabilities", async () => {
  const runtime = await createCloudToolAdapters();
  assert.deepEqual(
    runtime.manifests.map((manifest) => manifest.name),
    [
      "bash",
      "request_permissions",
      "read_file",
      "apply_patch",
      "write_file",
      "refresh_session_sources",
      "upload_artifacts",
    ],
  );
  for (const name of ["bash", "request_permissions", "read_file", "apply_patch", "write_file", "upload_artifacts"]) {
    assert.equal(runtime.manifests.find((manifest) => manifest.name === name)?.exposure, "direct");
  }
  assert.equal(runtime.manifests.find((manifest) => manifest.name === "refresh_session_sources")?.exposure, "deferred");
});

test("session source refresh remains a Runtime-only incremental import adapter", async () => {
  const runtime = await createCloudToolAdapters();
  const refresh = runtime.manifests.find((manifest) => manifest.name === "refresh_session_sources");
  assert.equal("modes" in (refresh?.policy ?? {}), false);
  assert.match(staticDescription(refresh?.tool), /after another tool adds or updates/i);
  assert.match(staticDescription(refresh?.tool), /workspace files are preserved/i);
});

test("cloud Bash adapter propagates cancellation", async () => {
  const runtime = await createCloudToolAdapters();
  const bash = executable(runtime, "bash");
  const signal = AbortSignal.abort(new DOMException("Stopped", "AbortError"));
  const input = { command: "echo ignored" };
  await assert.rejects(async () => bash(input, { ...options, abortSignal: signal }), /has no execution permit/);
  const permit = await durableCloudPermit(runtime, input);
  await assert.rejects(async () => bash(input, { ...options, abortSignal: signal, executionPermit: permit } as never), {
    name: "AbortError",
  });
});

test("cloud execution environment describes behavior without exposing transport details", () => {
  assert.equal(CLOUD_EXECUTION_ENVIRONMENT.network.access, "restricted");
  assert.equal(CLOUD_EXECUTION_ENVIRONMENT.workspace.persistence, "session");
  assert.doesNotMatch(JSON.stringify(CLOUD_EXECUTION_ENVIRONMENT), /proxy|squid|socket/i);
});

test("cloud adapters derive sandbox enforcement from the authorization mode", async () => {
  const reviewed = await createCloudToolAdapters("risk-based-approval");
  try {
    assert.deepEqual(reviewed.environment.permissions, {
      profileId: ":workspace",
      enforcement: "managed",
      authorizationMode: "risk-based-approval",
    });
    assert.equal(reviewed.permissionProfile.type, "managed");
    assert.equal(
      reviewed.permissionProfile.type === "managed" &&
        reviewed.permissionProfile.fileSystem.type === "restricted" &&
        reviewed.permissionProfile.fileSystem.entries.some((entry) => entry.access === "write"),
      true,
    );
  } finally {
    await reviewed.dispose();
  }

  const unrestricted = await createCloudToolAdapters("full-access");
  try {
    assert.deepEqual(unrestricted.environment.permissions, {
      profileId: ":danger-full-access",
      enforcement: "disabled",
      authorizationMode: "full-access",
    });
    assert.deepEqual(unrestricted.permissionProfile, { type: "disabled" });
  } finally {
    await unrestricted.dispose();
  }
});
