import assert from "node:assert/strict";
import test from "node:test";

import { RUNTIME_CONTEXT_PROJECTION_VERSION } from "@repo/agent-runtime";

import type { ToolCatalog } from "../tools/catalog.js";
import type { TurnCapabilities } from "./capabilities.js";
import type { CloudRecoveryClaim, TurnRecoveryBoundary } from "./physical.js";
import {
  cloudContextSourceDigest,
  createInteractionResponse,
  resumeClaimedAgentRun,
  wakeSessionTurn,
  type ClaimedRecoveryDependencies,
  type InteractionResponseRunDependencies,
  type RunAgentInput,
} from "./run.js";

const providerBinding = {
  id: "provider",
  model: "model",
  baseUrl: "https://provider.example/v1",
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  supportsImageInput: true,
  providerKind: "openai_responses",
} as const;

const capabilities: TurnCapabilities = {
  provider: { ...providerBinding, accessToken: "secret" },
  plugins: {
    schemaVersion: 1,
    snapshotId: "snapshot",
    snapshotDigest: "0".repeat(64),
    plugins: [],
    connectionGrants: [],
  },
  skills: [],
  media: { providers: [] },
  memories: [],
};

const boundary: TurnRecoveryBoundary = {
  runId: "run",
  attemptEpoch: 2n,
  stepIndex: -1,
  sessionId: "session",
  historyRevision: 7,
  settingsRevision: 3n,
  historyDigest: "1".repeat(64),
  instructionDigest: "2".repeat(64),
  toolCatalogDigest: "3".repeat(64),
  workspaceDigest: "4".repeat(64),
  compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
  remoteBinding: "remote",
  snapshot: {
    schemaVersion: 1,
    execution: {
      operation: "delivery",
      reasoningEffort: "medium",
      authorizationMode: "ask-for-approval",
      pluginActivations: [],
      contextSourceDigest: cloudContextSourceDigest(capabilities),
      skills: [],
      activeSkillName: null,
      instructions: null,
      providerBinding,
    },
  },
};

const recovery = (): Extract<CloudRecoveryClaim, { state: "claimed" }> => ({
  state: "claimed",
  token: { sessionId: boundary.sessionId, runId: boundary.runId, attemptEpoch: boundary.attemptEpoch },
  boundary,
  modelRunSettings: {
    sessionId: boundary.sessionId,
    turnId: boundary.runId,
    attemptEpoch: boundary.attemptEpoch,
    revision: boundary.settingsRevision,
    providerId: providerBinding.id,
    model: providerBinding.model,
    reasoningEffort: "medium",
    authorizationMode: "ask-for-approval",
  },
});

function dependencies(overrides: Partial<ClaimedRecoveryDependencies> = {}) {
  let failed = 0;
  let released = 0;
  let executed = 0;
  let drained = 0;
  let executionInput: RunAgentInput | undefined;
  const deps: ClaimedRecoveryDependencies = {
    getSession: async () => ({ id: boundary.sessionId }) as never,
    renewCapabilities: async () => capabilities,
    getRun: async () =>
      ({
        id: boundary.runId,
        sessionId: boundary.sessionId,
        outputMessageId: boundary.runId,
      }) as never,
    execute: async (execution) => {
      executed++;
      executionInput = execution.input;
      return {
        arrayBuffer: async () => {
          drained++;
          return new ArrayBuffer(0);
        },
      };
    },
    fail: async () => {
      failed++;
    },
    release: async () => {
      released++;
    },
    ...overrides,
  };
  return {
    deps,
    state: () => ({ failed, released, executed, drained, executionInput }),
  };
}

test("claimed recovery reacquires authority, resumes the selected boundary, and drains the response", async () => {
  const { deps, state } = dependencies();
  await resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps);

  assert.deepEqual(state(), {
    failed: 0,
    released: 0,
    executed: 1,
    drained: 1,
    executionInput: {
      reasoningEffort: "medium",
      capabilities: {
        provider: { ...providerBinding, accessToken: "secret" },
        plugins: {
          schemaVersion: 1,
          snapshotId: "snapshot",
          snapshotDigest: "0".repeat(64),
          plugins: [],
          connectionGrants: [],
        },
        skills: [],
        media: { providers: [] },
        memories: [],
      },
      trigger: "submit-message",
      expectedRevision: 7,
      requestId: "recovery-run-2",
    },
  });
});

test("claimed recovery ignores a renewed plugin resolver identity when the frozen projection is unchanged", async () => {
  const renewed = {
    ...capabilities,
    plugins: {
      ...capabilities.plugins,
      snapshotId: "renewed-snapshot",
      snapshotDigest: "9".repeat(64),
    },
  };
  const { deps, state } = dependencies({ renewCapabilities: async () => renewed });

  await resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps);

  assert.equal(state().failed, 0);
  assert.equal(state().released, 0);
  assert.equal(state().executed, 1);
  assert.equal(state().drained, 1);
  assert.equal(state().executionInput?.capabilities.plugins.snapshotId, "renewed-snapshot");
});

test("context source digest tracks plugin semantics without adopting resolver identity", () => {
  const withPlugin: TurnCapabilities = {
    ...capabilities,
    plugins: {
      ...capabilities.plugins,
      plugins: [
        {
          manifest: {
            schemaVersion: 1,
            id: "docs@marketplace",
            version: "1.0.0",
            digest: `sha256:${"a".repeat(64)}`,
            displayName: "Docs",
            description: "Read documents.",
            source: "system",
            trust: "system",
            mcpServers: [],
          },
          activation: { pluginId: "docs@marketplace" },
        },
      ],
    },
  };
  const renewedIdentity: TurnCapabilities = {
    ...withPlugin,
    plugins: {
      ...withPlugin.plugins,
      snapshotId: "renewed-snapshot",
      snapshotDigest: "8".repeat(64),
    },
  };
  const changedProjection: TurnCapabilities = {
    ...renewedIdentity,
    plugins: {
      ...renewedIdentity.plugins,
      plugins: renewedIdentity.plugins.plugins.map((plugin) => ({
        ...plugin,
        manifest: { ...plugin.manifest, digest: `sha256:${"b".repeat(64)}` },
      })),
    },
  };

  assert.equal(cloudContextSourceDigest(renewedIdentity), cloudContextSourceDigest(withPlugin));
  assert.notEqual(cloudContextSourceDigest(changedProjection), cloudContextSourceDigest(withPlugin));
});

test("provider generation drift fails before SDK re-entry and releases the claimed attempt", async () => {
  const { deps, state } = dependencies({
    renewCapabilities: async () => ({
      provider: { ...providerBinding, accessToken: "secret", baseUrl: "https://changed.example/v1" },
      plugins: {
        schemaVersion: 1,
        snapshotId: "snapshot",
        snapshotDigest: "0".repeat(64),
        plugins: [],
        connectionGrants: [],
      },
      skills: [],
      media: { providers: [] },
      memories: [],
    }),
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps), /provider binding changed/);
  assert.deepEqual(state(), {
    failed: 1,
    released: 1,
    executed: 0,
    drained: 0,
    executionInput: undefined,
  });
});

test("recovery fails closed when non-secret context capabilities drift", async () => {
  const { deps, state } = dependencies({
    renewCapabilities: async () => ({
      ...capabilities,
      skills: [{ id: "skill", name: "Skill", description: "changed", body: "changed", files: {} }],
    }),
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps), /context capabilities changed/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
  assert.equal(state().executed, 0);
});

test("direct Turn wake reconciles the old workspace before resuming the replacement owner", async () => {
  const order: string[] = [];
  const claimed = recovery();
  await wakeSessionTurn("run", {} as ToolCatalog, {
    claim: async () => {
      order.push("claim");
      return claimed;
    },
    reconcileSandboxes: async () => {
      order.push("reconcile");
    },
    prepare: async (value) => {
      order.push("prepare");
      return value;
    },
    resume: async () => {
      order.push("resume");
    },
    settleInterrupted: async () => assert.fail("claimed recovery must not settle"),
  });
  assert.deepEqual(order, ["claim", "reconcile", "prepare", "resume"]);
});

test("production recovery fails closed without a renewed upper-host capability", async () => {
  const { deps, state } = dependencies({
    renewCapabilities: async () => {
      throw new Error("turn recovery requires a renewed upper-host capability");
    },
  });
  await assert.rejects(resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps), /renewed upper-host capability/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
  assert.equal(state().executed, 0);
});

test("response drain failure terminalizes and releases the recovered attempt", async () => {
  const { deps, state } = dependencies({
    execute: async () => ({
      arrayBuffer: async () => {
        throw new Error("stream failed");
      },
    }),
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), {} as ToolCatalog, deps), /stream failed/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
});

test("Interaction response dispatches the atomically admitted physical attempt", async () => {
  let dispatched: CloudRecoveryClaim | undefined;
  const deps: InteractionResponseRunDependencies = {
    submit: async () => ({
      admitted: true,
      outcome: "applied",
      response_id: "response",
      revision: 8,
      token: recovery().token,
    }),
    loadRecovery: async () => recovery(),
    dispatch: (claimed) => {
      dispatched = claimed;
    },
    fail: async () => assert.fail("admitted response must not fail"),
    release: async () => assert.fail("admitted response must retain its lease for execution"),
  };
  const result = await createInteractionResponse(
    "session",
    { interactionId: "interaction", subjectRevision: 1, idempotencyKey: "response" },
    { principal: { type: "user", id: "user" }, channel: "chat" },
    {} as ToolCatalog,
    deps,
  );
  assert.deepEqual(result, { outcome: "applied", response_id: "response", revision: 8 });
  assert.equal(dispatched?.state, "claimed");
});

test("duplicate Interaction response returns the same result without scheduling a terminal attempt", async () => {
  let loads = 0;
  const deps: InteractionResponseRunDependencies = {
    submit: async () => ({
      admitted: false,
      outcome: "applied",
      response_id: "response",
      revision: 8,
      token: recovery().token,
    }),
    loadRecovery: async () => {
      loads++;
      return recovery();
    },
    dispatch: () => assert.fail("terminal duplicate must not dispatch"),
    fail: async () => assert.fail("terminal duplicate must not fail"),
    release: async () => assert.fail("terminal duplicate must not release"),
  };
  assert.deepEqual(
    await createInteractionResponse(
      "session",
      { interactionId: "interaction", subjectRevision: 1, idempotencyKey: "response" },
      { principal: { type: "user", id: "user" }, channel: "chat" },
      {} as ToolCatalog,
      deps,
    ),
    { outcome: "applied", response_id: "response", revision: 8 },
  );
  assert.equal(loads, 0);
});

test("Interaction scheduling failure terminalizes and releases the admitted attempt", async () => {
  let failed = 0;
  let released = 0;
  const deps: InteractionResponseRunDependencies = {
    submit: async () => ({
      admitted: true,
      outcome: "applied",
      response_id: "response",
      revision: 8,
      token: recovery().token,
    }),
    loadRecovery: async () => {
      throw new Error("scheduler unavailable");
    },
    dispatch: () => assert.fail("failed recovery load must not dispatch"),
    fail: async () => {
      failed++;
    },
    release: async () => {
      released++;
    },
  };
  await assert.rejects(
    createInteractionResponse(
      "session",
      { interactionId: "interaction", subjectRevision: 1, idempotencyKey: "response" },
      { principal: { type: "user", id: "user" }, channel: "chat" },
      {} as ToolCatalog,
      deps,
    ),
    /scheduler unavailable/,
  );
  assert.equal(failed, 1);
  assert.equal(released, 1);
});
