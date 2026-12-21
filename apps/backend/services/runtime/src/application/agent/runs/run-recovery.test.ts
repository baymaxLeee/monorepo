import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";

import { TurnAbortError, RUNTIME_CONTEXT_PROJECTION_VERSION } from "@repo/runtime-core";

import { runs as runsService } from "../../../bootstrap/runs.js";
import { createTurnHost } from "../../../bootstrap/turn-host.js";
import type { TurnCapabilities } from "./capabilities.js";
import type { CloudRecoveryClaim, TurnRecoveryBoundary } from "./ports.js";
import { cloudContextSourceDigest, type ClaimedRecoveryDependencies } from "./recovery.js";
import type { InteractionResponseRunDependencies } from "./run.js";

const { createInteractionResponse, resumeClaimedAgentRun, wakeSessionTurn } = runsService;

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
  toolGrant: "test-grant",
  memory: null,
};

const boundary: TurnRecoveryBoundary = {
  turnId: "run",
  modelRunId: null,
  attemptEpoch: 2n,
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
    execution: {
      operation: "delivery",
      pluginActivations: [],
      contextSourceDigest: cloudContextSourceDigest(capabilities),
      activeSkillName: null,
      instructions: null,
      providerBinding,
    },
  },
};

const recovery = (): Extract<CloudRecoveryClaim, { state: "claimed" }> => ({
  state: "claimed",
  token: { sessionId: boundary.sessionId, runId: boundary.turnId, attemptEpoch: boundary.attemptEpoch },
  boundary,
  modelRunSettings: {
    sessionId: boundary.sessionId,
    turnId: boundary.turnId,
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
  let executionCapabilities: TurnCapabilities | undefined;
  const deps: ClaimedRecoveryDependencies = {
    register: () => new AbortController().signal,
    assertLease: async () => {},
    getSession: async () => ({ id: boundary.sessionId }) as never,
    renewCapabilities: async () => capabilities,
    getRun: async () =>
      ({
        id: boundary.turnId,
        sessionId: boundary.sessionId,
        outputMessageId: boundary.turnId,
      }) as never,
    start: (execution) => {
      executed++;
      executionCapabilities = execution.capabilities;
    },
    settle: async () => {
      failed++;
    },
    release: async () => {
      released++;
    },
    ...overrides,
  };
  return {
    deps,
    state: () => ({ failed, released, executed, executionCapabilities }),
  };
}

test("claimed recovery reacquires authority and transfers the selected boundary to one producer", async () => {
  const { deps, state } = dependencies();
  await resumeClaimedAgentRun(recovery(), createTurnHost(), deps);

  assert.deepEqual(state(), {
    failed: 0,
    released: 0,
    executed: 1,
    executionCapabilities: capabilities,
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

  await resumeClaimedAgentRun(recovery(), createTurnHost(), deps);

  assert.equal(state().failed, 0);
  assert.equal(state().released, 0);
  assert.equal(state().executed, 1);
  assert.equal(state().executionCapabilities?.plugins.snapshotId, "renewed-snapshot");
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

test("a recovery snapshot cannot rebind a different model to the selected settings revision", async () => {
  const claim = recovery();
  const { deps, state } = dependencies();
  await assert.rejects(
    resumeClaimedAgentRun(
      { ...claim, modelRunSettings: { ...claim.modelRunSettings, model: "different" } },
      createTurnHost(),
      deps,
    ),
    /provider binding differs/,
  );
  assert.deepEqual(state(), { failed: 1, released: 1, executed: 0, executionCapabilities: undefined });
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
      toolGrant: "test-grant",
      memory: null,
    }),
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), createTurnHost(), deps), /provider binding changed/);
  assert.deepEqual(state(), {
    failed: 1,
    released: 1,
    executed: 0,
    executionCapabilities: undefined,
  });
});

test("recovery fails closed when non-secret context capabilities drift", async () => {
  const { deps, state } = dependencies({
    renewCapabilities: async () => ({
      ...capabilities,
      skills: [{ id: "skill", name: "Skill", description: "changed", body: "changed", files: {} }],
    }),
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), createTurnHost(), deps), /context capabilities changed/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
  assert.equal(state().executed, 0);
});

test("direct Turn wake resumes only the admitted replacement owner", async () => {
  const order: string[] = [];
  const claimed = recovery();
  await wakeSessionTurn("run", createTurnHost(), {
    claim: async () => {
      order.push("claim");
      return claimed;
    },
    resume: async () => {
      order.push("resume");
    },
    settleInterrupted: async () => assert.fail("claimed recovery must not settle"),
  });
  assert.deepEqual(order, ["claim", "resume"]);
});

test("production recovery fails closed without a renewed upper-host capability", async () => {
  const { deps, state } = dependencies({
    renewCapabilities: async () => {
      throw new Error("turn recovery requires a renewed upper-host capability");
    },
  });
  await assert.rejects(resumeClaimedAgentRun(recovery(), createTurnHost(), deps), /renewed upper-host capability/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
  assert.equal(state().executed, 0);
});

test("producer startup failure terminalizes and releases the recovered attempt", async () => {
  const { deps, state } = dependencies({
    start: () => {
      throw new Error("stream failed");
    },
  });

  await assert.rejects(resumeClaimedAgentRun(recovery(), createTurnHost(), deps), /stream failed/);
  assert.equal(state().failed, 1);
  assert.equal(state().released, 1);
});

test("only a newly resolved Interaction wakes the Session, even when scheduling fails", async () => {
  for (const wake of [true, false]) {
    const scheduled: string[] = [];
    const deps: InteractionResponseRunDependencies = {
      submit: async () => ({ wake, outcome: "applied", response_id: "response", revision: 8 }),
      async wake(sessionId) {
        scheduled.push(sessionId);
        throw new Error("scheduler unavailable");
      },
    };
    const response = await createInteractionResponse(
      "session",
      { interactionId: "interaction", subjectRevision: 1, idempotencyKey: "response" },
      { principal: { type: "user", id: "user" }, channel: "chat" },
      createTurnHost(),
      deps,
    );
    assert.deepEqual(response, { outcome: "applied", response_id: "response", revision: 8 });
    assert.deepEqual(scheduled, wake ? ["session"] : []);
  }
});

for (const kind of ["user-cancelled", "ownership-lost", "failed", "cancel-at-settlement"] as const)
  test("recovery preparation releases the claimed epoch on " + kind, async () => {
    const actions: string[] = [];
    const { deps, state } = dependencies({
      assertLease: async () => {
        if (kind === "failed" || kind === "cancel-at-settlement") throw new Error("preparation failed");
        throw new TurnAbortError(kind);
      },
      settle: async (token, result) => {
        assert.deepEqual(token, recovery().token);
        if (kind === "cancel-at-settlement" && result.status === "failed") throw new TurnAbortError("user-cancelled");
        actions.push(result.status);
      },
    });
    const resume = resumeClaimedAgentRun(recovery(), createTurnHost(), deps);
    if (kind === "failed") await assert.rejects(resume, /preparation failed/);
    else await resume;
    assert.deepEqual(actions, kind === "ownership-lost" ? [] : [kind === "failed" ? "failed" : "cancelled"]);
    assert.equal(state().released, 1);
    assert.equal(state().executed, 0);
  });

test("shutdown joins a claimed recovery before releasing its dependencies", async () => {
  const host = createTurnHost();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await wakeSessionTurn("run", host, {
    claim: async () => recovery(),
    resume: async () => {
      started.resolve();
      await finish.promise;
    },
    settleInterrupted: async () => assert.fail("expected a claimed recovery"),
  });
  await started.promise;
  let closed = false;
  const draining = runsService.closeSessionRunners(host).then(() => {
    closed = true;
  });
  await nextTick();
  assert.equal(closed, false);
  finish.resolve();
  await draining;
  assert.equal(closed, true);
});
