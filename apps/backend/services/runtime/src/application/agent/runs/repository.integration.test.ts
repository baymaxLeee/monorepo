import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { ResolvedTurnPluginSnapshot } from "@repo/agent-runtime";
import { convertToModelMessages } from "ai";
import { and, desc, eq } from "drizzle-orm";

import { getDb, getSql } from "../../../infrastructure/persistence/index.js";
import {
  assetClaimIntents,
  threadItems,
  threadSettings,
  threads,
  toolEffects,
  turnAttempts,
  turnInputs,
  turnLeases,
  turnPluginSnapshots,
  turnRecoveryBoundaries,
  threadTurns,
  turnSteps,
} from "../../../infrastructure/persistence/schema.js";
import { ConflictError } from "../../errors.js";
import { publishSessionFile, deleteWorkspaceSessionFile } from "../../session-files.js";
import {
  createSession as createRuntimeSession,
  deleteSession,
  unfinishedSessionTurnId,
  getFeedbackTarget,
  getSession,
  getSessionHistory,
  createMessage,
  listMessages,
  rebuildThreadItemProjection,
  selectSessionHistory,
  updateSessionAuthorizationMode,
  updateSessionModel,
} from "../../thread-journal.js";
import { updateTurnSettings } from "../../turn-settings.js";
import { readWorkspaceCheckout } from "../../workspace-checkout.js";
import { startModelStep } from "../observability/lifecycle.js";
import { acquireRunLease, cancelRun, reconcileOrphanedRuns, registerRunController, releaseRun } from "./lease.js";
import {
  claimToolEffect,
  claimOrphanedTurnRecovery,
  claimAgentRunOperation,
  finalizeAgentRunJournal,
  persistCompletedStep,
  finishAgentRun,
  interruptRuns,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  recordToolCallFinish,
  requestAgentRunCancellation,
} from "./repository.js";
import { persistedMessagesToModelUiMessages } from "./run.js";
import { sandboxExecutionLifecycle } from "./sandbox-executions.js";
import { acceptAgentRunInput, listAgentRunInputs, agentRunInputStore } from "./steering.js";

const enabled = process.env.RUNTIME_POSTGRES_INTEGRATION === "1";

function textParts(text: string) {
  return [{ type: "text" as const, text }];
}

function identifier(prefix: string): string {
  return `${prefix}_${randomBytes(10).toString("hex")}`;
}

function lease(claim: { runId: string; attemptEpoch: bigint }) {
  return { runId: claim.runId, attemptEpoch: claim.attemptEpoch };
}

function recoveryBoundary(claim: { historyMessageId: string; historyRevision: number }) {
  return {
    sessionId: "",
    historyMessageId: claim.historyMessageId,
    historyRevision: claim.historyRevision,
    historyDigest: "1".repeat(64),
    instructionDigest: "2".repeat(64),
    toolCatalogDigest: "3".repeat(64),
    workspaceDigest: "4".repeat(64),
    compactorVersion: "runtime-context-projection-v2",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 3 as const,
      execution: {
        operation: "submit-message" as const,
        assistantMessageId: identifier("assistant"),
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
        pluginActivations: [],
        skills: [],
        generateTitle: false,
        activeSkillName: null,
        instructions: null,
        providerBinding: {
          id: "test-provider",
          model: "test-model",
          baseUrl: "https://example.test/v1",
          contextWindow: 128_000,
          maxOutputTokens: 8_000,
          supportsImageInput: false,
          providerKind: "chat",
        },
      },
    },
  };
}

async function createSession(): Promise<{ sessionId: string }> {
  const sessionId = identifier("cv");
  const now = new Date();
  await getDb().transaction(async (tx) => {
    await tx.insert(threads).values({
      id: sessionId,
      createRequestId: identifier("create"),
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(threadSettings).values({
      threadId: sessionId,
      revision: 1n,
      providerId: "test-provider",
      model: "test-model",
      reasoningEffort: "medium",
      authorizationMode: "ask-for-approval",
      createdAt: now,
    });
  });
  return { sessionId };
}

async function claimSubmit(sessionId: string, requestId = identifier("req"), inputMessageId = identifier("msg")) {
  const claim = await claimAgentRunOperation({
    sessionId,
    providerId: "test-provider",
    model: "test-model",
    requestId,
    expectedRevision: 0,
    operation: "submit-message",
    inputMessage: {
      id: inputMessageId,
      role: "user",
      content: { version: 2, parts: [{ type: "text", text: "hello" }] },
    },
  });
  return { ...claim, inputMessageId, sessionId };
}

async function startClaimedModelStep(
  claim: Awaited<ReturnType<typeof claimSubmit>>,
  stepNumber = 0,
  recoveryExecution: Parameters<typeof startModelStep>[0]["recoveryExecution"] = recoveryBoundary(claim).snapshot
    .execution,
): Promise<void> {
  if (claim.duplicate) throw new Error("model step fixture requires a newly admitted Turn");
  await startModelStep({
    runId: claim.runId,
    attemptEpoch: claim.attemptEpoch,
    settingsRevision: claim.stepSettings.revision,
    stepNumber,
    recoveryExecution: {
      reasoningEffort: recoveryExecution.reasoningEffort,
      authorizationMode: recoveryExecution.authorizationMode,
      instructions: recoveryExecution.instructions,
      providerBinding: recoveryExecution.providerBinding,
    },
  });
}

async function freezeClaimedModelStep(claim: Awaited<ReturnType<typeof claimSubmit>>, stepNumber = 0): Promise<void> {
  const boundary = recoveryBoundary(claim);
  await persistTurnRecoveryBoundary(lease(claim), {
    ...boundary,
    sessionId: claim.sessionId,
  });
  await startClaimedModelStep(claim, stepNumber, boundary.snapshot.execution);
}

async function cleanup(sessionId: string): Promise<void> {
  await getDb().delete(threads).where(eq(threads.id, sessionId));
}

after(async () => {
  if (enabled) await getSql().end();
});

test("concurrent claims for one Session reject the second active Turn explicitly", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claims = await Promise.allSettled([
      claimSubmit(sessionId, identifier("req")),
      claimSubmit(sessionId, identifier("req")),
    ]);
    const fulfilled = claims.filter((result) => result.status === "fulfilled");
    const rejected = claims.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]?.reason instanceof ConflictError);
    assert.equal(rejected[0]?.reason.code, "active_run_exists");

    const runs = await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId));
    const persistedMessages = await getDb().select().from(threadItems).where(eq(threadItems.threadId, sessionId));
    const leases = await getDb().select().from(turnLeases).where(eq(turnLeases.threadId, sessionId));
    assert.equal(runs.length, 1);
    assert.equal(persistedMessages.length, 1);
    assert.equal(leases.length, 1);
  } finally {
    await cleanup(sessionId);
  }
});

test("different Sessions can run concurrently without a shared workspace lock", { skip: !enabled }, async () => {
  const first = await createSession();
  const second = await createSession();
  try {
    const [firstClaim, secondClaim] = await Promise.all([
      claimSubmit(first.sessionId, identifier("req")),
      claimSubmit(second.sessionId, identifier("req")),
    ]);

    assert.notEqual(firstClaim.runId, secondClaim.runId);
    assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, first.sessionId))).length, 1);
    assert.equal(
      (await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, second.sessionId))).length,
      1,
    );
  } finally {
    await cleanup(first.sessionId);
    await cleanup(second.sessionId);
  }
});

test(
  "Turn admission resolves complete step settings after an empty Thread was created",
  { skip: !enabled },
  async () => {
    const thread = await createRuntimeSession({
      request_id: identifier("create"),
      provider_id: "test-provider",
    });
    const sessionId = thread.id;
    try {
      assert.equal(thread.model, "");
      assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId))).length, 0);

      const claim = await claimSubmit(sessionId);
      assert.equal(claim.duplicate, false);
      if (claim.duplicate) throw new Error("new request unexpectedly reused an existing Turn");

      const [session] = await getDb()
        .select({ model: threadSettings.model, settingsRevision: threadSettings.revision })
        .from(threads)
        .innerJoin(
          threadSettings,
          and(eq(threadSettings.threadId, threads.id), eq(threadSettings.revision, threads.currentSettingsRevision)),
        )
        .where(eq(threads.id, sessionId));
      assert.deepEqual(session, { model: "test-model", settingsRevision: 2n });
      assert.deepEqual(claim.stepSettings, {
        threadId: sessionId,
        turnId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        revision: 2n,
        providerId: "test-provider",
        model: "test-model",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
      });
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("Turn settings and future Thread settings remain sparse independent snapshots", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    if (claim.duplicate) throw new Error("new request unexpectedly reused an existing Turn");
    const activeSession = await getSession(sessionId);
    assert.equal(activeSession.active_run_id, claim.runId);
    assert.equal(activeSession.active_attempt_epoch, claim.attemptEpoch.toString());

    const activeModel = await updateTurnSettings({
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch,
      patch: {
        providerId: "active-provider",
        model: "active-model",
        reasoningEffort: "high",
      },
    });
    assert.equal(activeModel.status, "applied");

    await updateSessionModel(sessionId, {
      providerId: "future-provider",
      model: "future-model",
      reasoningEffort: "low",
    });
    const activeAuthorization = await updateTurnSettings({
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch,
      patch: { authorizationMode: "full-access" },
    });
    assert.equal(activeAuthorization.status, "applied");

    const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
    const [attempt] = await getDb()
      .select()
      .from(turnAttempts)
      .where(and(eq(turnAttempts.turnId, claim.runId), eq(turnAttempts.attemptEpoch, claim.attemptEpoch)));
    assert.ok(thread);
    assert.ok(attempt);
    const [future] = await getDb()
      .select()
      .from(threadSettings)
      .where(and(eq(threadSettings.threadId, sessionId), eq(threadSettings.revision, thread.currentSettingsRevision)));
    const [active] = await getDb()
      .select()
      .from(threadSettings)
      .where(and(eq(threadSettings.threadId, sessionId), eq(threadSettings.revision, attempt.nextSettingsRevision)));
    assert.deepEqual(
      future && {
        providerId: future.providerId,
        model: future.model,
        reasoningEffort: future.reasoningEffort,
        authorizationMode: future.authorizationMode,
      },
      {
        providerId: "future-provider",
        model: "future-model",
        reasoningEffort: "low",
        authorizationMode: "ask-for-approval",
      },
    );
    assert.deepEqual(
      active && {
        providerId: active.providerId,
        model: active.model,
        reasoningEffort: active.reasoningEffort,
        authorizationMode: active.authorizationMode,
      },
      {
        providerId: "active-provider",
        model: "active-model",
        reasoningEffort: "high",
        authorizationMode: "full-access",
      },
    );
    assert.equal(attempt.settingsRevision, 1n, "admission settings remain immutable");

    const revisionCount = await getDb()
      .select({ revision: threadSettings.revision })
      .from(threadSettings)
      .where(eq(threadSettings.threadId, sessionId));
    const unavailable = await updateTurnSettings({
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch + 1n,
      patch: { authorizationMode: "risk-based-approval" },
    });
    assert.deepEqual(unavailable, { status: "target-unavailable" });
    assert.equal(
      (
        await getDb()
          .select({ revision: threadSettings.revision })
          .from(threadSettings)
          .where(eq(threadSettings.threadId, sessionId))
      ).length,
      revisionCount.length,
      "rejected target updates cannot append a settings revision",
    );
  } finally {
    await cleanup(sessionId);
  }
});

test("Turn plugin snapshots are immutable and never persist connection grants", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const snapshot: ResolvedTurnPluginSnapshot = {
      schemaVersion: 1,
      snapshotId: identifier("snapshot"),
      snapshotDigest: `sha256:${"a".repeat(64)}`,
      plugins: [],
      connectionGrants: [
        {
          pluginId: "knowledge@platform",
          serverName: "knowledge",
          headers: { authorization: "Bearer must-not-persist" },
        },
      ],
    };

    await persistAgentRunPluginSnapshot(lease(claim), snapshot);
    await persistAgentRunPluginSnapshot(lease(claim), snapshot);
    const [row] = await getDb()
      .select({ snapshot: turnPluginSnapshots.snapshot })
      .from(turnPluginSnapshots)
      .where(eq(turnPluginSnapshots.turnId, claim.runId));
    assert.ok(row);
    assert.deepEqual(await readAgentRunPluginSnapshot(lease(claim)), row.snapshot);
    const serialized = JSON.stringify(row.snapshot);
    assert.equal(serialized.includes("connectionGrants"), false);
    assert.equal(serialized.includes("must-not-persist"), false);

    await assert.rejects(
      persistAgentRunPluginSnapshot(lease(claim), { ...snapshot, snapshotId: identifier("snapshot") }),
      /plugin snapshot is immutable/,
    );
  } finally {
    await cleanup(sessionId);
  }
});

test("lease takeover increments the epoch and fences the old Turn owner", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    if (claim.duplicate) throw new Error("new request unexpectedly reused an existing Turn");
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    const next = await acquireRunLease(sessionId, claim.runId);
    assert.equal(next.attemptEpoch, claim.attemptEpoch + 1n);
    await assert.rejects(
      persistAgentRunPluginSnapshot(lease(claim), {
        schemaVersion: 1,
        snapshotId: identifier("snapshot"),
        snapshotDigest: "a".repeat(64),
        plugins: [],
        connectionGrants: [],
      }),
      (error: unknown) => error instanceof ConflictError && error.code === "run_lease_lost",
    );
    await assert.rejects(
      readAgentRunPluginSnapshot(lease(claim)),
      (error: unknown) => error instanceof ConflictError && error.code === "run_lease_lost",
    );
    await releaseRun(lease(claim));
    const [current] = await getDb().select().from(turnLeases).where(eq(turnLeases.turnId, claim.runId));
    assert.equal(current?.attemptEpoch, next.attemptEpoch, "stale release must not delete the new owner lease");
    await releaseRun(next);
  } finally {
    await cleanup(sessionId);
  }
});

test(
  "completed tool effects replay across attempts and changed identities fail closed",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    let current: ReturnType<typeof lease> | undefined;
    try {
      const claim = await claimSubmit(sessionId);
      const effect = {
        runId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        toolCallId: identifier("tool"),
        toolName: "test_tool",
        toolInput: { value: 1 },
        observedToolInput: { redacted: true },
      };
      assert.deepEqual(await claimToolEffect(effect), { state: "execute" });
      await assert.rejects(
        claimToolEffect(effect),
        (error: unknown) => error instanceof ConflictError && error.code === "tool_effect_unconfirmed",
      );
      await recordToolCallFinish({
        ...effect,
        status: "completed",
        output: { ok: true, value: 2 },
        durationMs: 1,
      });
      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, claim.runId));
      current = await acquireRunLease(sessionId, claim.runId);
      assert.deepEqual(await claimToolEffect({ ...effect, ...current }), {
        state: "replay",
        output: { ok: true, value: 2 },
      });
      await assert.rejects(
        claimToolEffect({ ...effect, ...current, toolInput: { value: 3 }, observedToolInput: { redacted: true } }),
        (error: unknown) => error instanceof ConflictError && error.code === "tool_effect_identity_conflict",
      );
      assert.equal((await getDb().select().from(toolEffects).where(eq(toolEffects.id, effect.toolCallId))).length, 1);
    } finally {
      if (current) await releaseRun(current);
      await cleanup(sessionId);
    }
  },
);

test("an unconfirmed tool effect from an older attempt requires reconciliation", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  let current: ReturnType<typeof lease> | undefined;
  try {
    const claim = await claimSubmit(sessionId);
    const effect = {
      runId: claim.runId,
      attemptEpoch: claim.attemptEpoch,
      toolCallId: identifier("tool"),
      toolName: "test_tool",
      toolInput: { value: 1 },
    };
    assert.deepEqual(await claimToolEffect(effect), { state: "execute" });
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    current = await acquireRunLease(sessionId, claim.runId);
    await assert.rejects(
      claimToolEffect({ ...effect, ...current }),
      (error: unknown) => error instanceof ConflictError && error.code === "tool_effect_unconfirmed",
    );
  } finally {
    if (current) await releaseRun(current);
    await cleanup(sessionId);
  }
});

test("provider tool-call ids are scoped to a logical Turn", { skip: !enabled }, async () => {
  const first = await createSession();
  const second = await createSession();
  try {
    const [left, right] = await Promise.all([claimSubmit(first.sessionId), claimSubmit(second.sessionId)]);
    const toolCallId = identifier("tool");
    assert.deepEqual(
      await claimToolEffect({
        ...lease(left),
        toolCallId,
        toolName: "test_tool",
        toolInput: { side: "left" },
      }),
      { state: "execute" },
    );
    assert.deepEqual(
      await claimToolEffect({
        ...lease(right),
        toolCallId,
        toolName: "test_tool",
        toolInput: { side: "right" },
      }),
      { state: "execute" },
    );
    assert.equal((await getDb().select().from(toolEffects).where(eq(toolEffects.id, toolCallId))).length, 2);
  } finally {
    await Promise.all([cleanup(first.sessionId), cleanup(second.sessionId)]);
  }
});

test(
  "replacement controllers retain cancellation ownership until their own attempt releases",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    const old = lease(await claimSubmit(sessionId));
    const first = registerRunController(old);
    let latest = old;
    try {
      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, old.runId));
      latest = await acquireRunLease(sessionId, old.runId);
      const current = registerRunController(latest);
      assert.equal(first.aborted, true);
      assert.equal(registerRunController(old).aborted, true);
      assert.equal(registerRunController(latest), current);
      const cancelled = new Promise<void>((done) => {
        current.addEventListener("abort", () => done(), { once: true });
      });
      const completed = cancelRun(sessionId, old.runId);
      await cancelled;
      await releaseRun(old);
      const waiting = Symbol();
      assert.equal(await Promise.race([completed, delay(30, waiting)]), waiting);
      await finishAgentRun({ ...latest, status: "cancelled" });
      await releaseRun(latest);
      assert.equal(await completed, true);
    } finally {
      await releaseRun(latest);
      await cleanup(sessionId);
    }
  },
);

test(
  "Thread creation remains execution-free, reuses the same Runtime Session, and rejects changed input",
  { skip: !enabled },
  async () => {
    const requestId = identifier("create");
    const first = await createRuntimeSession({
      request_id: requestId,
      provider_id: "provider-a",
      authorization_mode: "risk-based-approval",
    });
    try {
      assert.equal(first.provider_id, "provider-a");
      assert.equal(first.model, "");
      assert.equal(first.authorization_mode, "risk-based-approval");
      assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, first.id))).length, 0);
      const retry = await createRuntimeSession({
        request_id: requestId,
        provider_id: "provider-a",
        authorization_mode: "risk-based-approval",
      });
      assert.equal(retry.id, first.id);
      await assert.rejects(
        createRuntimeSession({
          request_id: requestId,
          provider_id: "provider-a",
          authorization_mode: "ask-for-approval",
        }),
        (error: unknown) => error instanceof ConflictError,
      );
    } finally {
      await cleanup(first.id);
    }
  },
);

test("Thread reads are journal-authoritative without a live Runtime owner", { skip: !enabled }, async () => {
  const created = await createRuntimeSession({
    request_id: identifier("create"),
    provider_id: "test-provider",
    model: "test-model",
    reasoning_effort: "medium",
    authorization_mode: "ask-for-approval",
  });
  try {
    const user = await createMessage({
      sessionId: created.id,
      role: "user",
      content: { version: 2, parts: textParts("persisted question") },
      select: true,
    });
    const assistant = await createMessage({
      sessionId: created.id,
      role: "assistant",
      content: { version: 2, parts: textParts("persisted answer") },
      parentMessageId: user.id,
      select: true,
    });

    const firstRead = await getSession(created.id);
    assert.equal(firstRead.active_run_id, null);
    assert.equal(firstRead.active_attempt_epoch, null);
    assert.equal(firstRead.latest_run_id, null);
    assert.deepEqual(
      firstRead.messages.map((message) => [message.id, message.content.parts]),
      [
        [user.id, textParts("persisted question")],
        [assistant.id, textParts("persisted answer")],
      ],
    );
    assert.deepEqual(await getSession(created.id), firstRead);
  } finally {
    await cleanup(created.id);
  }
});

test("the immutable item version repairs a corrupted current projection", { skip: !enabled }, async () => {
  const created = await createRuntimeSession({
    request_id: identifier("create"),
    provider_id: "test-provider",
    model: "test-model",
  });
  try {
    const message = await createMessage({
      sessionId: created.id,
      role: "user",
      content: { version: 2, parts: textParts("durable") },
      select: true,
    });
    await getSql().begin(async (sql) => {
      await sql.unsafe("ALTER TABLE public.thread_items DISABLE TRIGGER trg_thread_items_append_version");
      await sql`
        UPDATE public.thread_items
        SET content=${JSON.stringify({ version: 2, parts: textParts("corrupt") })}::jsonb, status='failed'
        WHERE thread_id=${created.id} AND id=${message.id}
      `;
      await sql.unsafe("ALTER TABLE public.thread_items ENABLE TRIGGER trg_thread_items_append_version");
    });

    assert.equal(await rebuildThreadItemProjection(created.id, message.id), true);
    assert.equal(await rebuildThreadItemProjection(created.id, message.id), false);
    const [repaired] = await getDb()
      .select({ content: threadItems.content, status: threadItems.status, revision: threadItems.revision })
      .from(threadItems)
      .where(and(eq(threadItems.threadId, created.id), eq(threadItems.id, message.id)));
    assert.deepEqual(repaired, {
      content: { version: 2, parts: textParts("durable") },
      status: "ok",
      revision: 1n,
    });
  } finally {
    await cleanup(created.id);
  }
});

test("history selection reclaims terminal and expired run leases", { skip: !enabled }, async () => {
  for (const staleKind of ["terminal", "expired"] as const) {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      if (staleKind === "terminal") {
        await getDb()
          .update(threadTurns)
          .set({ status: "completed", completedAt: new Date() })
          .where(eq(threadTurns.id, claim.runId));
      } else {
        await getDb()
          .update(turnLeases)
          .set({ expiresAt: new Date(0) })
          .where(eq(turnLeases.turnId, claim.runId));
      }

      const detail = await selectSessionHistory(sessionId, {
        leaf_message_id: claim.inputMessageId,
        expected_revision: 1,
      });
      assert.equal(detail.selected_message_id, claim.inputMessageId);
      assert.equal(detail.revision, 2);
      const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
      assert.equal(run?.status, staleKind === "terminal" ? "completed" : "interrupted");
      const leases = await getDb().select().from(turnLeases).where(eq(turnLeases.threadId, sessionId));
      assert.equal(leases.length, 0);
    } finally {
      await cleanup(sessionId);
    }
  }
});

test("terminal run cleanup and session deletion cannot leave blocking leases", { skip: !enabled }, async () => {
  const finished = await createSession();
  const deleted = await createSession();
  try {
    const finishedClaim = await claimSubmit(finished.sessionId);
    await finishAgentRun({ ...lease(finishedClaim), status: "failed", error: "provider failed" });
    assert.equal(
      (await getDb().select().from(turnLeases).where(eq(turnLeases.threadId, finished.sessionId))).length,
      0,
    );

    const deletedClaim = await claimSubmit(deleted.sessionId);
    await getDb()
      .update(threadTurns)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(threadTurns.id, deletedClaim.runId));
    await deleteSession(deleted.sessionId);
    assert.equal((await getDb().select().from(threads).where(eq(threads.id, deleted.sessionId))).length, 0);
    assert.equal((await getDb().select().from(turnLeases).where(eq(turnLeases.threadId, deleted.sessionId))).length, 0);
  } finally {
    await cleanup(finished.sessionId);
    await cleanup(deleted.sessionId);
  }
});

test("message listing reads the selected pointer and graph from one ordered snapshot", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const newLeafId = identifier("msg");
    let listing: ReturnType<typeof listMessages> | undefined;
    await getSql().begin(async (tx) => {
      const [blocker] = await tx`select pg_backend_pid() as pid`;
      await tx`lock table threads in access exclusive mode`;
      listing = listMessages(sessionId);
      const deadline = Date.now() + 5_000;
      while (true) {
        const blocked = await getSql()`
          select pid from pg_stat_activity where ${blocker.pid} = any(pg_blocking_pids(pid))
        `;
        if (blocked.length > 0) break;
        assert.ok(Date.now() < deadline, "message listing did not reach the session lock");
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
      await tx`
        with next_item as (
          update threads
          set item_sequence = item_sequence + 1,
              history_revision = history_revision + 1,
              selected_item_id = ${newLeafId},
              updated_at = now()
          where id = ${sessionId}
          returning item_sequence
        )
        insert into thread_items (
          id, thread_id, turn_id, ordinal, role, content, status,
          parent_item_id, branch_index, revision, created_at, updated_at
        )
        select ${newLeafId}, ${sessionId}, ${claim.runId}, next_item.item_sequence, 'assistant',
          ${JSON.stringify({ version: 2, parts: [{ type: "text", text: "new leaf" }] })}::jsonb,
          'ok', ${claim.inputMessageId}, 0, 1, now(), now()
        from next_item
      `;
    });

    const history = await listing;
    assert.deepEqual(
      history?.map((message) => message.id),
      [claim.inputMessageId, newLeafId],
    );
  } finally {
    await cleanup(sessionId);
  }
});

test("an exact request retry reuses its run while changed payload is rejected", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const requestId = identifier("req");
    const inputMessageId = identifier("msg");
    const first = await claimSubmit(sessionId, requestId, inputMessageId);
    const duplicate = await claimSubmit(sessionId, requestId, inputMessageId);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.runId, first.runId);
    assert.equal(duplicate.historyRevision, first.historyRevision);
    assert.ok(duplicate.streaming);
    await finishAgentRun({ ...lease(first), status: "completed" });
    const settled = await claimSubmit(sessionId, requestId, inputMessageId);
    assert.ok(settled.duplicate);
    assert.equal(settled.streaming, false);

    await assert.rejects(
      claimAgentRunOperation({
        sessionId,
        providerId: "test-provider",
        model: "test-model",
        requestId,
        expectedRevision: 0,
        operation: "submit-message",
        inputMessage: {
          id: inputMessageId,
          role: "user",
          content: { version: 2, parts: [{ type: "text", text: "changed after retry" }] },
        },
      }),
      (error: unknown) => error instanceof ConflictError && error.code === "request_id_conflict",
    );

    const runs = await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId));
    const persistedMessages = await getDb().select().from(threadItems).where(eq(threadItems.threadId, sessionId));
    assert.equal(runs.length, 1);
    assert.equal(persistedMessages.length, 1);
  } finally {
    await cleanup(sessionId);
  }
});

test("journal finalization rolls tool updates back with message failure", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const toolCallId = identifier("tool");
    await getDb()
      .insert(toolEffects)
      .values({
        id: toolCallId,
        turnId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        toolName: "test_tool",
        status: "running",
        inputDigest: "0".repeat(64),
        inputJson: {},
        createdAt: new Date(),
      });

    const output = { ok: true, status: "completed", data: { value: 1 } };
    await assert.rejects(
      finalizeAgentRunJournal({
        ...lease(claim),
        parts: [{ type: "tool-test_tool", toolCallId, state: "output-available", output }],
        aborted: false,
        message: {
          id: claim.inputMessageId,
          content: { version: 2, parts: [{ type: "text", text: "collision" }] },
          status: "ok",
        },
        status: "completed",
      }),
    );

    const [toolCall] = await getDb().select().from(toolEffects).where(eq(toolEffects.id, toolCallId));
    const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    const leases = await getDb().select().from(turnLeases).where(eq(turnLeases.turnId, claim.runId));
    const persistedMessages = await getDb().select().from(threadItems).where(eq(threadItems.threadId, sessionId));
    assert.equal(toolCall?.status, "running");
    assert.equal(toolCall?.outputJson, null);
    assert.equal(run?.status, "running");
    assert.equal(run?.outputItemId, null);
    assert.equal(leases.length, 1);
    assert.equal(persistedMessages.length, 1);
  } finally {
    await cleanup(sessionId);
  }
});

test("journal finalization is idempotent and cancellation closes tool state", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await freezeClaimedModelStep(claim);
    const runningToolId = identifier("tool");
    const todoToolId = identifier("todo");
    const todoOutput = {
      ok: true,
      status: "completed",
      data: {
        plan: [
          { id: "done", status: "completed" },
          { id: "open", status: "pending" },
        ],
      },
    };
    await getDb()
      .insert(toolEffects)
      .values([
        {
          id: runningToolId,
          turnId: claim.runId,
          attemptEpoch: claim.attemptEpoch,
          toolName: "client_tool",
          status: "running",
          inputDigest: "0".repeat(64),
          inputJson: {},
          createdAt: new Date(),
        },
        {
          id: todoToolId,
          turnId: claim.runId,
          attemptEpoch: claim.attemptEpoch,
          toolName: "update_plan",
          status: "completed",
          inputDigest: "0".repeat(64),
          inputJson: {},
          outputJson: todoOutput,
          createdAt: new Date(),
          completedAt: new Date(),
        },
      ]);
    const outputMessageId = identifier("msg");
    const first = await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [{ type: "tool-client_tool", toolCallId: runningToolId, state: "output-error", errorText: "已取消。" }],
      aborted: true,
      message: {
        id: outputMessageId,
        content: { version: 2, parts: [{ type: "text", text: "cancelled" }] },
        status: "failed",
      },
      status: "cancelled",
    });
    const duplicate = await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [],
      aborted: false,
      message: {
        id: identifier("msg"),
        content: { version: 2, parts: [{ type: "text", text: "must not persist" }] },
        status: "ok",
      },
      status: "completed",
    });

    assert.deepEqual(duplicate, first);
    assert.equal(first.outputMessageId, outputMessageId);
    const toolCalls = await getDb().select().from(toolEffects).where(eq(toolEffects.turnId, claim.runId));
    const running = toolCalls.find((row) => row.id === runningToolId);
    const todo = toolCalls.find((row) => row.id === todoToolId);
    assert.equal(running?.status, "failed");
    assert.equal(running?.error, "已取消。");
    assert.deepEqual(todo?.outputJson, {
      ...todoOutput,
      data: {
        plan: [
          { id: "done", status: "completed" },
          { id: "open", status: "cancelled" },
        ],
      },
    });
    const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    const persistedMessages = await getDb().select().from(threadItems).where(eq(threadItems.threadId, sessionId));
    const leases = await getDb().select().from(turnLeases).where(eq(turnLeases.turnId, claim.runId));
    assert.equal(run?.status, "cancelled");
    assert.equal(run?.outputItemId, outputMessageId);
    assert.equal(persistedMessages.length, 2);
    assert.equal(leases.length, 0);
  } finally {
    await cleanup(sessionId);
  }
});

test("client continuation validation and journal merge share the claim transaction", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const frozen = await persistAgentRunPluginSnapshot(lease(claim), {
      schemaVersion: 1,
      snapshotId: identifier("frozen"),
      snapshotDigest: `sha256:${"1".repeat(64)}`,
      plugins: [],
      connectionGrants: [],
    });
    const assistantId = identifier("msg");
    const envelope = recoveryBoundary(claim);
    await persistTurnRecoveryBoundary(lease(claim), {
      ...envelope,
      sessionId,
      snapshot: {
        ...envelope.snapshot,
        execution: { ...envelope.snapshot.execution, assistantMessageId: assistantId },
      },
    });
    await startClaimedModelStep(claim, 0, envelope.snapshot.execution);
    const completed = {
      type: "tool-Bash" as const,
      toolCallId: "completed",
      state: "output-available" as const,
      input: { command: "printf authoritative" },
      output: { status: "completed", ok: true, data: { output: "authoritative" } },
    };
    const awaiting = {
      type: "tool-ask_user" as const,
      toolCallId: "question",
      state: "input-available" as const,
      input: {
        questions: [
          { id: "q", header: "Choice", question: "Choose", options: [{ label: "A", description: "First option" }] },
        ],
      },
      toolMetadata: { agent: { execution: "client" } },
    };
    const supplement = {
      sessionId,
      runId: claim.runId,
      clientMessageId: identifier("input"),
      mode: "follow-up" as const,
      parts: textParts("keep this context"),
    };
    await acceptAgentRunInput(supplement);
    const inbox = agentRunInputStore(lease(claim));
    assert.deepEqual(await inbox.take("step-end"), [
      { id: supplement.clientMessageId, parts: supplement.parts, mode: supplement.mode },
    ]);
    await inbox.settle({
      type: "not-delivered",
      id: supplement.clientMessageId,
      message: { role: "user", content: supplement.parts },
      reason: "waiting-for-tool-results",
    });
    const waiting = await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [completed, awaiting],
      aborted: false,
      status: "completed",
      message: { id: assistantId, status: "ok", content: { version: 2, parts: [completed, awaiting] } },
    });
    assert.equal(waiting.status, "waiting");
    assert.equal((await listAgentRunInputs(supplement))[0]?.state, "accepted");
    const [waitingMessage] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
    assert.ok(waitingMessage);
    const operation = {
      sessionId,
      providerId: "test-provider",
      model: "test-model",
      requestId: identifier("req"),
      expectedRevision: 1,
      operation: "tool-continuation" as const,
      targetMessageId: assistantId,
    };
    const response = (value: string, id = "q") => ({
      id: assistantId,
      role: "assistant" as const,
      metadata: waitingMessage.content.metadata,
      parts: [
        {
          ...completed,
          output: { status: "completed", ok: true, data: { output: "stale live snapshot" } },
        },
        {
          ...awaiting,
          state: "output-available" as const,
          output: { ok: true, status: "completed", data: { answers: { [id]: { answers: [value] } } } },
        },
      ],
    });
    await assert.rejects(
      claimAgentRunOperation({ ...operation, continuationMessage: response("forged", "unrequested") }),
      /requested question IDs/,
    );
    const [unchanged] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
    const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
    assert.equal(unchanged?.historyRevision, 1n);
    assert.deepEqual(message?.content.parts, [completed, awaiting]);
    assert.equal(message?.content.metadata?.startedAt, undefined);
    assert.equal(message?.content.metadata?.completedAt, undefined);
    assert.deepEqual((await listMessages(sessionId)).at(-1)?.content.metadata, message?.content.metadata);
    assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId))).length, 1);
    assert.equal((await getDb().select().from(turnLeases).where(eq(turnLeases.threadId, sessionId))).length, 0);

    await getDb()
      .update(threadTurns)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(threadTurns.id, claim.runId));
    await assert.rejects(
      claimAgentRunOperation({
        ...operation,
        requestId: identifier("req"),
        continuationMessage: response("late"),
      }),
      (error: unknown) => error instanceof ConflictError && error.code === "turn_not_waiting",
    );
    await getDb()
      .update(threadTurns)
      .set({ status: "waiting", completedAt: null })
      .where(eq(threadTurns.id, claim.runId));

    await updateSessionAuthorizationMode(sessionId, "full-access");
    await updateSessionModel(sessionId, { providerId: "new-provider", model: "new-model", reasoningEffort: "high" });
    const waitingUpdate = await updateTurnSettings({
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch,
      patch: { reasoningEffort: "max", authorizationMode: "risk-based-approval" },
    });
    assert.equal(waitingUpdate.status, "applied");
    assert.equal(waitingUpdate.status === "applied" && waitingUpdate.settings.revision, 4n);
    await assert.rejects(
      claimAgentRunOperation({ ...operation, providerId: "new-provider", continuationMessage: response("a") }),
      (error: unknown) => error instanceof ConflictError && error.code === "turn_snapshot_conflict",
    );
    const valid = { ...operation, continuationMessage: response("a") };
    const continued = await claimAgentRunOperation(valid);
    assert.equal(continued.runId, claim.runId, "tool continuation must retain the logical Turn identity");
    assert.equal(continued.duplicate, false);
    if (continued.duplicate) throw new Error("tool continuation unexpectedly reused an attempt");
    assert.deepEqual(continued.continuationToolStep, { attemptEpoch: claim.attemptEpoch, stepIndex: 0 });
    const resumedInbox = agentRunInputStore(lease(continued));
    assert.deepEqual(await resumedInbox.take("start"), [
      { id: supplement.clientMessageId, parts: supplement.parts, mode: supplement.mode },
    ]);
    await resumedInbox.settle({
      type: "delivered",
      id: supplement.clientMessageId,
      message: { role: "user", content: supplement.parts },
      stepNumber: 0,
    });
    assert.equal((await listAgentRunInputs(supplement))[0]?.state, "delivered");
    assert.ok(!continued.duplicate);
    assert.deepEqual(continued.settings, {
      reasoningEffort: "max",
      authorizationMode: "risk-based-approval",
    });
    assert.deepEqual(continued.stepSettings, {
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch + 1n,
      revision: 4n,
      providerId: "test-provider",
      model: "test-model",
      reasoningEffort: "max",
      authorizationMode: "risk-based-approval",
    });
    const future = await getSession(sessionId);
    assert.deepEqual(
      {
        providerId: future.provider_id,
        model: future.model,
        reasoningEffort: future.reasoning_effort,
        authorizationMode: future.authorization_mode,
      },
      {
        providerId: "new-provider",
        model: "new-model",
        reasoningEffort: "high",
        authorizationMode: "full-access",
      },
    );
    assert.equal(continued.startedAt, claim.startedAt);
    assert.equal(continued.attemptEpoch, claim.attemptEpoch + 1n);
    assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId))).length, 1);
    const attempts = await getDb()
      .select()
      .from(turnAttempts)
      .where(eq(turnAttempts.turnId, claim.runId))
      .orderBy(turnAttempts.attemptEpoch);
    assert.deepEqual(
      attempts.map((attempt) => [attempt.attemptEpoch, attempt.status]),
      [
        [1n, "waiting"],
        [2n, "running"],
      ],
    );
    assert.deepEqual(await readAgentRunPluginSnapshot(lease(continued)), frozen);
    const retried = await claimAgentRunOperation(valid);
    assert.equal(retried.runId, continued.runId);
    assert.equal(retried.duplicate, true);
    const [merged] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
    assert.deepEqual(merged?.content.parts, [completed, valid.continuationMessage.parts[1]]);
    assert.ok(continued.continuationToolStep);
    const finalized = await finalizeAgentRunJournal({
      ...lease(continued),
      continuationToolStep: continued.continuationToolStep,
      parts: valid.continuationMessage.parts,
      aborted: false,
      status: "completed",
      message: {
        id: assistantId,
        status: "ok",
        content: { version: 2, parts: valid.continuationMessage.parts },
      },
    });
    assert.equal(finalized.status, "completed", "a continuation may settle before sampling another model step");
  } finally {
    await cleanup(sessionId);
  }
});

test("a waiting logical Turn blocks admission of a second Turn", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await freezeClaimedModelStep(claim);
    await persistAgentRunPluginSnapshot(lease(claim), {
      schemaVersion: 1,
      snapshotId: identifier("frozen"),
      snapshotDigest: `sha256:${"2".repeat(64)}`,
      plugins: [],
      connectionGrants: [],
    });
    const assistantId = identifier("msg");
    const awaiting = {
      type: "tool-ask_user" as const,
      toolCallId: "question",
      state: "input-available" as const,
      input: {
        questions: [
          { id: "q", header: "Choice", question: "Choose", options: [{ label: "A", description: "First option" }] },
        ],
      },
      toolMetadata: { agent: { execution: "client" } },
    };
    await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [awaiting],
      aborted: false,
      status: "completed",
      message: { id: assistantId, status: "ok", content: { version: 2, parts: [awaiting] } },
    });

    assert.equal(await unfinishedSessionTurnId(sessionId), claim.runId);
    await assert.rejects(
      claimAgentRunOperation({
        sessionId,
        providerId: "test-provider",
        model: "test-model",
        requestId: identifier("req"),
        expectedRevision: 1,
        operation: "submit-message",
        inputMessage: {
          id: identifier("msg"),
          role: "user",
          content: { version: 2, parts: [{ type: "text", text: "start another task" }] },
        },
      }),
      (error: unknown) => error instanceof ConflictError && error.code === "active_run_exists",
    );
    assert.equal((await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId))).length, 1);
  } finally {
    await cleanup(sessionId);
  }
});

test("feedback attribution survives deleting the source of a copied fork reply", { skip: !enabled }, async () => {
  const { sessionId: sourceSessionId } = await createSession();
  const { sessionId: forkSessionId } = await createSession();
  try {
    const claim = await claimSubmit(sourceSessionId);
    await freezeClaimedModelStep(claim);
    const sourceMessageId = identifier("msg");
    await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [{ type: "text", text: "source reply" }],
      aborted: false,
      status: "completed",
      message: {
        id: sourceMessageId,
        status: "ok",
        content: { version: 2, parts: [{ type: "text", text: "source reply" }] },
      },
    });
    const forkMessageId = identifier("msg");
    await getDb()
      .insert(threadItems)
      .values({
        id: forkMessageId,
        threadId: forkSessionId,
        feedbackTurnId: claim.runId,
        feedbackProviderId: "test-provider",
        feedbackModel: "test-model",
        ordinal: 1n,
        role: "assistant",
        content: {
          version: 2,
          parts: [{ type: "text", text: "source reply" }],
          metadata: {
            fork: {
              conversationId: sourceSessionId,
              messageId: sourceMessageId,
              turnId: claim.runId,
              providerId: "test-provider",
              model: "test-model",
            },
          },
        },
        status: "ok",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

    await deleteSession(sourceSessionId);

    assert.deepEqual(await getFeedbackTarget(forkSessionId, forkMessageId), {
      turn_id: claim.runId,
      provider_id: "test-provider",
      model: "test-model",
    });
  } finally {
    await cleanup(forkSessionId);
    await cleanup(sourceSessionId).catch(() => {});
  }
});

test(
  "cancelling a waiting approval is atomic, idempotent, and rejects late responses",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      await persistAgentRunPluginSnapshot(lease(claim), {
        schemaVersion: 1,
        snapshotId: identifier("frozen"),
        snapshotDigest: `sha256:${"3".repeat(64)}`,
        plugins: [],
        connectionGrants: [],
      });
      const assistantId = identifier("msg");
      const envelope = recoveryBoundary(claim);
      await persistTurnRecoveryBoundary(lease(claim), {
        ...envelope,
        sessionId,
        snapshot: {
          ...envelope.snapshot,
          execution: { ...envelope.snapshot.execution, assistantMessageId: assistantId },
        },
      });
      await startClaimedModelStep(claim, 0, envelope.snapshot.execution);
      const approvalRequest = {
        type: "dynamic-tool" as const,
        toolName: "Bash",
        toolCallId: "bash-call",
        state: "approval-requested" as const,
        input: { command: "echo hello" },
        approval: { id: "approval-once" },
      };
      const pending = {
        sessionId,
        runId: claim.runId,
        clientMessageId: identifier("input"),
        parts: textParts("queued before approval"),
        mode: "follow-up" as const,
      };
      await acceptAgentRunInput(pending);
      const waiting = await finalizeAgentRunJournal({
        ...lease(claim),
        parts: [approvalRequest],
        aborted: false,
        status: "completed",
        message: { id: assistantId, status: "ok", content: { version: 2, parts: [approvalRequest] } },
      });
      assert.equal(waiting.status, "waiting");
      assert.equal(await unfinishedSessionTurnId(sessionId), claim.runId);

      assert.equal(await cancelRun(sessionId, claim.runId), true);
      assert.equal(await cancelRun(sessionId, claim.runId), true, "repeated cancellation must be idempotent");
      assert.deepEqual(
        (await listAgentRunInputs(pending)).map(({ state, reason }) => [state, reason]),
        [["not_delivered", "aborted"]],
      );
      assert.equal(await unfinishedSessionTurnId(sessionId), null);

      const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
      const [attempt] = await getDb().select().from(turnAttempts).where(eq(turnAttempts.turnId, claim.runId));
      const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
      const [session] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      assert.equal(run?.status, "cancelled");
      assert.equal(attempt?.status, "cancelled");
      assert.equal(message?.status, "failed");
      assert.equal((message?.content.parts[0] as { state?: string } | undefined)?.state, "output-error");
      assert.equal(session?.historyRevision, 2n);
      assert.equal((await getDb().select().from(turnLeases).where(eq(turnLeases.turnId, claim.runId))).length, 0);

      await assert.rejects(
        claimAgentRunOperation({
          sessionId,
          providerId: "test-provider",
          model: "test-model",
          requestId: identifier("req"),
          expectedRevision: 2,
          operation: "tool-continuation",
          targetMessageId: assistantId,
          continuationMessage: {
            id: assistantId,
            role: "assistant",
            parts: [
              {
                ...approvalRequest,
                state: "approval-responded",
                approval: { ...approvalRequest.approval, approved: true },
              },
            ],
          },
        }),
      );
      assert.equal(
        (await getDb().select().from(turnAttempts).where(eq(turnAttempts.turnId, claim.runId))).length,
        1,
        "a late approval response must not create another attempt",
      );
    } finally {
      await cleanup(sessionId);
    }
  },
);

test(
  "a failed approval continuation terminalizes its approved tool call before the next Turn",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      await persistAgentRunPluginSnapshot(lease(claim), {
        schemaVersion: 1,
        snapshotId: identifier("frozen"),
        snapshotDigest: `sha256:${"4".repeat(64)}`,
        plugins: [],
        connectionGrants: [],
      });
      const assistantId = identifier("msg");
      const envelope = recoveryBoundary(claim);
      await persistTurnRecoveryBoundary(lease(claim), {
        ...envelope,
        sessionId,
        snapshot: {
          ...envelope.snapshot,
          execution: { ...envelope.snapshot.execution, assistantMessageId: assistantId },
        },
      });
      await startClaimedModelStep(claim, 0, envelope.snapshot.execution);
      const approvalRequest = {
        type: "dynamic-tool" as const,
        toolName: "Bash",
        toolCallId: "bash-approved-before-failure",
        state: "approval-requested" as const,
        input: { command: "echo hello" },
        approval: { id: "approval-once" },
      };
      const waiting = await finalizeAgentRunJournal({
        ...lease(claim),
        parts: [approvalRequest],
        aborted: false,
        status: "completed",
        message: { id: assistantId, status: "ok", content: { version: 2, parts: [approvalRequest] } },
      });
      assert.equal(waiting.status, "waiting");
      const [waitingMessage] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
      assert.ok(waitingMessage);

      const continued = await claimAgentRunOperation({
        sessionId,
        providerId: "test-provider",
        model: "test-model",
        requestId: identifier("req"),
        expectedRevision: 1,
        operation: "tool-continuation",
        targetMessageId: assistantId,
        continuationMessage: {
          id: assistantId,
          role: "assistant",
          metadata: waitingMessage.content.metadata,
          parts: [
            {
              ...approvalRequest,
              state: "approval-responded",
              approval: { ...approvalRequest.approval, approved: true as const },
            },
          ],
        },
      });
      if (continued.duplicate) throw new Error("approval continuation unexpectedly reused an attempt");
      assert.ok(continued.continuationToolStep);
      assert.deepEqual(
        await claimToolEffect({
          ...lease(continued),
          sourceAttemptEpoch: continued.continuationToolStep.attemptEpoch,
          toolCallId: approvalRequest.toolCallId,
          toolName: "Bash",
          toolInput: approvalRequest.input,
          stepIndex: continued.continuationToolStep.stepIndex,
        }),
        { state: "execute" },
      );
      const [claimedEffect] = await getDb()
        .select()
        .from(toolEffects)
        .where(eq(toolEffects.id, approvalRequest.toolCallId));
      assert.equal(claimedEffect?.attemptEpoch, claim.attemptEpoch, "the effect belongs to its issuing model step");
      assert.equal(claimedEffect?.stepIndex, 0);
      await finishAgentRun({
        ...lease(continued),
        status: "failed",
        error: "tool execution failed before producing a result",
      });

      const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, assistantId));
      assert.equal(message?.status, "failed");
      const terminal = message?.content.parts[0] as
        | { state?: string; approval?: { id?: string; approved?: boolean }; errorText?: string }
        | undefined;
      assert.equal(terminal?.state, "output-error");
      assert.deepEqual(terminal?.approval, { id: "approval-once", approved: true });
      assert.match(terminal?.errorText ?? "", /failed|失败|中断/);
      const [toolEffect] = await getDb()
        .select()
        .from(toolEffects)
        .where(eq(toolEffects.id, approvalRequest.toolCallId));
      assert.equal(toolEffect?.status, "failed");
      assert.equal(toolEffect?.itemId, assistantId);
      assert.ok(toolEffect?.completedAt);

      const next = await claimAgentRunOperation({
        sessionId,
        providerId: "test-provider",
        model: "test-model",
        requestId: identifier("req"),
        expectedRevision: 2,
        operation: "submit-message",
        inputMessage: {
          id: identifier("msg"),
          role: "user",
          content: { version: 2, parts: [{ type: "text", text: "continue after the failed Bash call" }] },
        },
      });
      const replay = persistedMessagesToModelUiMessages(await listMessages(sessionId, next.historyMessageId));
      await assert.doesNotReject(convertToModelMessages(replay));
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("failed SDK finalization terminalizes unfinished tool parts and effects", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await freezeClaimedModelStep(claim);
    const toolCallId = identifier("tool");
    const parts = [
      {
        type: "dynamic-tool",
        toolName: "Bash",
        toolCallId,
        state: "approval-responded",
        input: { command: "echo hello" },
        approval: { id: identifier("approval"), approved: true },
      },
    ];
    await getDb()
      .insert(toolEffects)
      .values({
        id: toolCallId,
        turnId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        toolName: "Bash",
        status: "running",
        inputDigest: "0".repeat(64),
        inputJson: { command: "echo hello" },
        createdAt: new Date(),
      });
    const messageId = identifier("msg");
    await finalizeAgentRunJournal({
      ...lease(claim),
      parts,
      aborted: false,
      status: "failed",
      error: "provider stream failed",
      message: {
        id: messageId,
        status: "failed",
        content: { version: 2, parts, metadata: { status: "failed" } },
      },
    });

    const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, messageId));
    const [toolEffect] = await getDb().select().from(toolEffects).where(eq(toolEffects.id, toolCallId));
    const terminal = message?.content.parts[0] as
      | { state?: string; approval?: { approved?: boolean }; errorText?: string }
      | undefined;
    assert.equal(message?.status, "failed");
    assert.equal(terminal?.state, "output-error");
    assert.equal(terminal?.approval?.approved, true);
    assert.match(terminal?.errorText ?? "", /失败/);
    assert.equal(toolEffect?.status, "failed");
    assert.equal(toolEffect?.itemId, messageId);
    assert.ok(toolEffect?.completedAt);
  } finally {
    await cleanup(sessionId);
  }
});

test(
  "finalization locks session before run so an expired lease claim cannot deadlock",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    let finalizing: ReturnType<typeof finalizeAgentRunJournal> | undefined;
    try {
      const claim = await claimSubmit(sessionId);
      await getSql().begin(async (tx) => {
        const [blocker] = await tx`select pg_backend_pid() as pid`;
        await tx`select id from threads where id = ${sessionId} for update`;
        finalizing = finalizeAgentRunJournal({
          ...lease(claim),
          parts: [],
          aborted: false,
          message: null,
          status: "completed",
        });
        // Wait for the actual row lock, not a timing guess about query completion.
        const deadline = Date.now() + 5_000;
        while (true) {
          const blocked = await getSql()`
          select pid from pg_stat_activity where ${blocker.pid} = any(pg_blocking_pids(pid))
        `;
          if (blocked.length > 0) break;
          assert.ok(Date.now() < deadline, "finalizer did not reach the session lock");
          await new Promise((resolve) => {
            setTimeout(resolve, 10);
          });
        }
        await tx`select id from thread_turns where id = ${claim.runId} for update nowait`;
      });
    } finally {
      await finalizing;
      await cleanup(sessionId);
    }
  },
);

test("terminal cleanup locks session before run and lease", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  let finishing: ReturnType<typeof finishAgentRun> | undefined;
  try {
    const claim = await claimSubmit(sessionId);
    await getSql().begin(async (tx) => {
      const [blocker] = await tx`select pg_backend_pid() as pid`;
      await tx`select id from threads where id = ${sessionId} for update`;
      finishing = finishAgentRun({ ...lease(claim), status: "failed", error: "provider failed" });
      const deadline = Date.now() + 5_000;
      while (true) {
        const blocked = await getSql()`
          select pid from pg_stat_activity where ${blocker.pid} = any(pg_blocking_pids(pid))
        `;
        if (blocked.length > 0) break;
        assert.ok(Date.now() < deadline, "terminal cleanup did not reach the session lock");
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
      await tx`select id from thread_turns where id = ${claim.runId} for update nowait`;
      await tx`select turn_id from turn_leases where turn_id = ${claim.runId} for update nowait`;
    });
  } finally {
    await finishing;
    await cleanup(sessionId);
  }
});

test("a trace completion gap cannot override the SDK outcome or leave a running step", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    if (claim.duplicate) throw new Error("new request unexpectedly reused an existing Turn");
    await getDb()
      .insert(turnSteps)
      .values({
        id: identifier("step"),
        threadId: sessionId,
        turnId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        settingsRevision: claim.stepSettings.revision,
        stepIndex: 0,
        kind: "model",
        status: "running",
        createdAt: new Date(),
      });
    const messageId = identifier("msg");
    const completedAt = new Date(Date.now() + 1_000);
    await finalizeAgentRunJournal({
      ...lease(claim),
      parts: [{ type: "text", text: "partial" }],
      aborted: false,
      status: "completed",
      message: {
        id: messageId,
        status: "ok",
        content: {
          version: 2,
          parts: [{ type: "text", text: "partial" }],
          metadata: { status: "completed", providerId: "forged-provider", model: "forged-model" },
        },
      },
      completedAt,
      durationMs: 4321,
    });
    const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, messageId));
    const [step] = await getDb().select().from(turnSteps).where(eq(turnSteps.turnId, claim.runId));
    assert.equal(run?.status, "completed");
    assert.equal(message?.status, "ok");
    assert.equal(message?.content.metadata?.status, "completed");
    assert.equal(message?.content.metadata?.providerId, claim.stepSettings.providerId);
    assert.equal(message?.content.metadata?.model, claim.stepSettings.model);
    assert.equal(message?.content.metadata?.startedAt, undefined);
    assert.equal(message?.content.metadata?.completedAt, undefined);
    const projected = (await listMessages(sessionId)).at(-1)?.content.metadata;
    assert.equal(projected?.startedAt, claim.startedAt);
    assert.equal(projected?.completedAt, completedAt.toISOString());
    assert.equal(projected?.durationMs, 4321);
    assert.equal(run?.durationMs, 4321);
    assert.equal(message?.content.metadata?.durationMs, undefined);
    assert.equal(run?.completedAt?.toISOString(), completedAt.toISOString());
    assert.equal(step?.status, "failed");
    assert.match(step?.summary ?? "", /trace/);
    assert.deepEqual(message?.content.parts, [{ type: "text", text: "partial" }]);
  } finally {
    await cleanup(sessionId);
  }
});

test("cancellation committed after the stream snapshot wins in journal finalization", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await freezeClaimedModelStep(claim);
    const toolCallId = identifier("tool");
    const parts = [{ type: "tool-ask_user", toolCallId, state: "input-available", input: {} }];
    await getDb()
      .insert(toolEffects)
      .values({
        id: toolCallId,
        turnId: claim.runId,
        attemptEpoch: claim.attemptEpoch,
        toolName: "ask_user",
        status: "running",
        inputDigest: "0".repeat(64),
        inputJson: {},
        createdAt: new Date(),
      });
    await requestAgentRunCancellation(claim.runId);
    const messageId = identifier("msg");
    await finalizeAgentRunJournal({
      ...lease(claim),
      parts,
      aborted: false,
      status: "completed",
      message: {
        id: messageId,
        status: "ok",
        content: { version: 2, parts, metadata: { status: "completed" } },
      },
    });
    const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    const [message] = await getDb().select().from(threadItems).where(eq(threadItems.id, messageId));
    const [toolCall] = await getDb().select().from(toolEffects).where(eq(toolEffects.id, toolCallId));
    assert.equal(run?.status, "cancelled");
    assert.equal(message?.status, "failed");
    assert.equal(message?.content.metadata?.status, "cancelled");
    assert.equal(message?.content.metadata?.startedAt, undefined);
    assert.equal(message?.content.metadata?.completedAt, undefined);
    const projected = (await listMessages(sessionId)).at(-1)?.content.metadata;
    assert.equal(projected?.startedAt, claim.startedAt);
    assert.equal(projected?.completedAt, run?.completedAt?.toISOString());
    assert.equal(projected?.durationMs, run!.completedAt!.getTime() - run!.startedAt.getTime());
    assert.ok(message);
    assert.equal((message.content.parts[0] as { state: string }).state, "output-error");
    assert.equal(toolCall?.status, "failed");
  } finally {
    await cleanup(sessionId);
  }
});

test(
  "late cleanup failure and stale orphan snapshots cannot overwrite a committed run",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      await finalizeAgentRunJournal({
        ...lease(claim),
        parts: [],
        aborted: false,
        message: null,
        status: "completed",
      });
      await finishAgentRun({ ...lease(claim), status: "failed", error: "cleanup failed after commit" });
      let [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
      assert.equal(run?.status, "completed");
      await interruptRuns([claim.runId]);
      [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
      assert.equal(run?.status, "completed");
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("a reaper waiting behind a takeover cannot interrupt the new owner", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  let pending: ReturnType<typeof interruptRuns> | undefined;
  try {
    const claim = await claimSubmit(sessionId);
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    await getSql().begin(async (tx) => {
      const [owner] = await tx`select pg_backend_pid() as pid`;
      await tx`select id from threads where id = ${sessionId} for update`;
      await tx`select id from thread_turns where id = ${claim.runId} for update`;
      pending = interruptRuns([claim.runId]);
      const deadline = Date.now() + 5_000;
      while (true) {
        const blocked =
          await getSql()`select pid from pg_stat_activity where ${owner.pid} = any(pg_blocking_pids(pid))`;
        if (blocked.length) break;
        assert.ok(Date.now() < deadline, "reaper did not wait on the owner");
        await delay(10);
      }
      await tx`
        insert into turn_attempts (
          turn_id, attempt_epoch, thread_id, operation, target_item_id,
          history_item_id, history_revision, settings_revision, next_settings_revision,
          status, started_at
        )
        select turn_id, attempt_epoch + 1, thread_id, 'recovery', target_item_id,
          history_item_id, history_revision, settings_revision, next_settings_revision,
          'running', now()
        from turn_attempts
        where turn_id = ${claim.runId} and attempt_epoch = ${claim.attemptEpoch.toString()}::bigint
      `;
      await tx`
        update turn_attempts
        set status = 'interrupted', completed_at = now()
        where turn_id = ${claim.runId} and attempt_epoch = ${claim.attemptEpoch.toString()}::bigint
      `;
      await tx`update turn_leases set attempt_epoch = attempt_epoch + 1, expires_at = now() + interval '10 minutes' where turn_id = ${claim.runId}`;
    });
    assert.deepEqual(await pending, []);
    const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    assert.equal(run?.status, "running");
  } finally {
    await pending;
    await cleanup(sessionId);
  }
});

test("orphan reconciliation rechecks a renewed lease before interrupting", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await interruptRuns([claim.runId]);
    let [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    assert.equal(run?.status, "running");
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    await interruptRuns([claim.runId]);
    [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
    assert.equal(run?.status, "interrupted");
  } finally {
    await cleanup(sessionId);
  }
});

test(
  "attempt recovery boundaries are immutable and copied into an atomically fenced recovery",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      const envelope = { ...recoveryBoundary(claim), sessionId };
      const stored = await persistTurnRecoveryBoundary(lease(claim), envelope);
      assert.deepEqual(await persistTurnRecoveryBoundary(lease(claim), envelope), stored);
      await assert.rejects(
        persistTurnRecoveryBoundary(lease(claim), { ...envelope, workspaceDigest: "5".repeat(64) }),
        (error: unknown) => error instanceof ConflictError && error.code === "recovery_boundary_conflict",
      );

      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, claim.runId));
      const recovery = await claimOrphanedTurnRecovery(claim.runId);
      assert.equal(recovery?.state, "claimed");
      if (recovery?.state !== "claimed") throw new Error("expected a recovery claim");
      assert.equal(recovery.decision, "regenerate-model");
      assert.equal(recovery.token.attemptEpoch, claim.attemptEpoch + 1n);
      assert.deepEqual(recovery.boundary.snapshot, envelope.snapshot);

      const attempts = await getDb()
        .select()
        .from(turnAttempts)
        .where(eq(turnAttempts.turnId, claim.runId))
        .orderBy(turnAttempts.attemptEpoch);
      assert.deepEqual(
        attempts.map((attempt) => [attempt.attemptEpoch, attempt.status, attempt.operation]),
        [
          [1n, "interrupted", "submit-message"],
          [2n, "running", "recovery"],
        ],
      );
      const envelopes = await getDb()
        .select()
        .from(turnRecoveryBoundaries)
        .where(eq(turnRecoveryBoundaries.turnId, claim.runId))
        .orderBy(turnRecoveryBoundaries.attemptEpoch, turnRecoveryBoundaries.stepIndex);
      assert.deepEqual(
        envelopes.map((item) => [item.attemptEpoch, item.historyDigest]),
        [
          [1n, envelope.historyDigest],
          [2n, envelope.historyDigest],
        ],
      );
    } finally {
      await cleanup(sessionId);
    }
  },
);

test(
  "orphan reconciliation cleans the old sandbox before handing off the fenced attempt",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      await persistTurnRecoveryBoundary(lease(claim), { ...recoveryBoundary(claim), sessionId });
      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, claim.runId));

      const order: string[] = [];
      let runnerError: unknown;
      let resolveRunner!: () => void;
      const runnerFinished = new Promise<void>((resolve) => {
        resolveRunner = resolve;
      });
      await reconcileOrphanedRuns(
        async (recovery) => {
          order.push("runner");
          try {
            const [run] = await getDb().select().from(threadTurns).where(eq(threadTurns.id, claim.runId));
            const [activeLease] = await getDb().select().from(turnLeases).where(eq(turnLeases.turnId, claim.runId));
            assert.equal(run?.status, "running", "takeover must not interrupt the logical Turn");
            assert.equal(recovery.token.attemptEpoch, claim.attemptEpoch + 1n);
            assert.equal(activeLease?.attemptEpoch, recovery.token.attemptEpoch);
          } catch (error) {
            runnerError = error;
          } finally {
            resolveRunner();
          }
        },
        {
          reconcileSandboxes: async () => {
            order.push("sandbox-cleanup");
          },
        },
      );
      await runnerFinished;
      if (runnerError) throw runnerError;
      assert.deepEqual(order, ["sandbox-cleanup", "runner"]);
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("a committed SDK step resumes at the next step instead of regenerating it", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const envelope = { ...recoveryBoundary(claim), sessionId };
    await persistTurnRecoveryBoundary(lease(claim), envelope);
    await persistCompletedStep(lease(claim), envelope.snapshot.execution.assistantMessageId, {
      version: 2,
      parts: [{ type: "text", text: "committed model step" }],
    });
    const updated = await updateTurnSettings({
      threadId: sessionId,
      turnId: claim.runId,
      attemptEpoch: claim.attemptEpoch,
      patch: { reasoningEffort: "high" },
    });
    assert.equal(updated.status, "applied");
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));

    const recovery = await claimOrphanedTurnRecovery(claim.runId);
    assert.equal(recovery?.state, "claimed");
    if (recovery?.state === "claimed") {
      assert.equal(recovery.decision, "resume-next-step");
      assert.equal(recovery.stepSettings.reasoningEffort, "high");
      assert.equal(recovery.stepSettings.revision, 2n);
      const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      assert.equal(thread?.currentSettingsRevision, 1n);
    }
  } finally {
    await cleanup(sessionId);
  }
});

test("a committed effect without its journaled SDK step is interrupted", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    await persistTurnRecoveryBoundary(lease(claim), { ...recoveryBoundary(claim), sessionId });
    const effect = {
      ...lease(claim),
      toolCallId: identifier("tool"),
      toolName: "side_effect",
      toolInput: { value: 1 },
    };
    assert.deepEqual(await claimToolEffect(effect), { state: "execute" });
    await recordToolCallFinish({ ...effect, status: "completed", output: { committed: true } });
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));

    assert.deepEqual(await claimOrphanedTurnRecovery(claim.runId), {
      state: "interrupted",
      decision: "interrupt",
    });
  } finally {
    await cleanup(sessionId);
  }
});

test("missing boundaries and unconfirmed effects interrupt instead of guessing", { skip: !enabled }, async () => {
  const missing = await createSession();
  try {
    const claim = await claimSubmit(missing.sessionId);
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    assert.deepEqual(await claimOrphanedTurnRecovery(claim.runId), {
      state: "interrupted",
      decision: "interrupt",
    });
  } finally {
    await cleanup(missing.sessionId);
  }

  const uncertain = await createSession();
  try {
    const claim = await claimSubmit(uncertain.sessionId);
    await persistTurnRecoveryBoundary(lease(claim), {
      ...recoveryBoundary(claim),
      sessionId: uncertain.sessionId,
    });
    await claimToolEffect({
      ...lease(claim),
      toolCallId: identifier("tool"),
      toolName: "side_effect",
      toolInput: { value: 1 },
    });
    await getDb()
      .update(turnLeases)
      .set({ expiresAt: new Date(0) })
      .where(eq(turnLeases.turnId, claim.runId));
    assert.deepEqual(await claimOrphanedTurnRecovery(claim.runId), {
      state: "interrupted",
      decision: "reconcile-effect",
    });
  } finally {
    await cleanup(uncertain.sessionId);
  }
});

test(
  "input admission rejects the closed step decision and retries against the same Turn id",
  { skip: !enabled, timeout: 5000 },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      const store = agentRunInputStore(lease(claim));
      const input = {
        sessionId,
        runId: claim.runId,
        clientMessageId: identifier("input"),
        mode: "follow-up" as const,
        parts: textParts("during handoff"),
      };
      assert.deepEqual(await store.take("step-end"), []);
      await assert.rejects(
        acceptAgentRunInput(input),
        (error: unknown) => error instanceof ConflictError && error.code === "agent_run_input_boundary_closed",
      );
      await store.open();
      assert.equal((await acceptAgentRunInput(input)).state, "accepted");
      assert.deepEqual(await store.take("step-end"), [
        { id: input.clientMessageId, parts: input.parts, mode: input.mode },
      ]);
      assert.equal((await acceptAgentRunInput(input)).state, "dispatching");
      await finishAgentRun({ ...lease(claim), status: "completed" });
      await assert.rejects(
        acceptAgentRunInput({ ...input, clientMessageId: identifier("late") }),
        (error: unknown) => error instanceof ConflictError && error.code === "agent_run_not_accepting_input",
      );
      assert.equal((await listAgentRunInputs(input)).length, 1);
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("recovery restores only confirmed inputs missing from its committed prefix", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  try {
    const claim = await claimSubmit(sessionId);
    const token = lease(claim);
    const initial = agentRunInputStore(token);
    const input = { sessionId, runId: claim.runId, mode: "next-turn" as const, parts: textParts("same text") };
    const ids = ["committed", "missing", "uncertain"];
    for (const id of ids) await acceptAgentRunInput({ ...input, clientMessageId: id });
    await initial.take("step-end");
    await initial.settle({
      type: "delivered",
      id: "missing",
      message: { role: "user", content: input.parts },
      stepNumber: 1,
    });
    const recovered = agentRunInputStore(token, new Set(["committed"]));
    assert.deepEqual(await recovered.take("start"), [{ id: "missing", mode: "follow-up", parts: input.parts }]);
    assert.deepEqual(await recovered.take("step-end"), []);
    const receipts = await listAgentRunInputs(input);
    assert.equal(receipts.find((row) => row.clientMessageId === "committed")?.state, "delivered");
    assert.equal(receipts.find((row) => row.clientMessageId === "uncertain")?.state, "dispatching");
  } finally {
    await cleanup(sessionId);
  }
});

test(
  "mixed turn inputs bind ordered text and authorized session attachments across retries",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    const other = await createSession();
    try {
      const file = await publishSessionFile({
        sessionId,
        assetId: randomUUID(),
        revisionId: randomUUID(),
        title: "README",
        filename: "README.md",
        mediaType: "text/markdown",
        sizeBytes: 3,
        sha256: "a".repeat(64),
        workspacePath: "/workspace/sources/attachments/upload/README.md",
        idempotencyKey: identifier("upload"),
        writerType: "user",
      });
      const claim = await claimSubmit(sessionId);
      const parts = [
        { type: "text" as const, text: "Read " },
        {
          type: "file" as const,
          filename: "README.md",
          mediaType: "text/markdown",
          url: `/api/chat-server/sessions/${sessionId}/files/${file.id}/content`,
        },
        { type: "text" as const, text: " then continue" },
      ];
      const input = {
        sessionId,
        runId: claim.runId,
        clientMessageId: identifier("input"),
        mode: "follow-up" as const,
        parts,
      };
      assert.equal((await acceptAgentRunInput(input)).state, "accepted");
      await assert.rejects(acceptAgentRunInput({ ...input, parts: [...parts].reverse() }), ConflictError);
      const store = agentRunInputStore(lease(claim));
      assert.deepEqual(await store.take("start"), [{ id: input.clientMessageId, mode: input.mode, parts }]);
      assert.equal((await acceptAgentRunInput(input)).state, "dispatching");
      const unavailable = { ...input, clientMessageId: identifier("unavailable") };
      const note = { ...input, clientMessageId: identifier("note"), parts: textParts("continue") };
      await acceptAgentRunInput(unavailable);
      await acceptAgentRunInput(note);
      const writer = agentRunInputStore(lease(claim), undefined, async () => {
        throw new Error("storage unavailable");
      });
      assert.deepEqual(await writer.take("step-end"), [
        { id: note.clientMessageId, mode: note.mode, parts: note.parts },
      ]);
      const rejected = await acceptAgentRunInput(unavailable);
      assert.equal(rejected.state, "not_delivered");
      assert.equal(rejected.reason, "attachment_unavailable");
      const otherClaim = await claimSubmit(other.sessionId);
      await assert.rejects(
        acceptAgentRunInput({
          ...input,
          sessionId: other.sessionId,
          runId: otherClaim.runId,
          parts: [
            {
              type: "file",
              mediaType: "text/plain",
              url: `/api/chat-server/sessions/${other.sessionId}/files/${file.id}/content`,
            },
          ],
        }),
        /not found/,
      );
      assert.deepEqual(await listAgentRunInputs({ sessionId: other.sessionId, runId: otherClaim.runId }), []);
    } finally {
      await cleanup(sessionId);
      await cleanup(other.sessionId);
    }
  },
);

test(
  "run input admission is idempotent, payload-bound, recoverable, and terminalized",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      const clientMessageId = identifier("input");
      const input = {
        sessionId,
        runId: claim.runId,
        clientMessageId,
        mode: "follow-up" as const,
        parts: textParts("use the other city"),
      };
      const accepted = await acceptAgentRunInput(input);
      assert.equal(accepted.state, "accepted");
      assert.deepEqual(await acceptAgentRunInput(input), accepted);
      await assert.rejects(
        acceptAgentRunInput({ ...input, parts: textParts("changed payload") }),
        (error: unknown) => error instanceof ConflictError && error.code === "run_input_id_conflict",
      );
      assert.deepEqual(await listAgentRunInputs({ sessionId, runId: claim.runId }), [accepted]);

      await finishAgentRun({ ...lease(claim), status: "completed" });
      const [settled] = await getDb().select().from(turnInputs).where(eq(turnInputs.id, clientMessageId));
      assert.equal(settled?.state, "not_delivered");
      assert.equal(settled?.reason, "finished");
      const retried = await acceptAgentRunInput(input);
      assert.equal(retried.state, "not_delivered");
      assert.equal(retried.reason, "finished");
      // Rows written before terminal stream finalization settled the inbox.
      for (const [stored, reported] of [
        ["accepted", "not_delivered"],
        ["dispatching", "unconfirmed"],
      ] as const) {
        await getDb().update(turnInputs).set({ state: stored, reason: null }).where(eq(turnInputs.id, clientMessageId));
        assert.equal((await listAgentRunInputs(input))[0]?.state, reported);
        assert.equal((await acceptAgentRunInput(input)).state, reported);
      }
    } finally {
      await cleanup(sessionId);
    }
  },
);

test(
  "workspace checkout is atomic with publication and fences superseded attempts and Turns",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const first = await claimSubmit(sessionId);
      const scope = { sessionId };
      const sandboxAttempt = { runId: first.runId, attemptEpoch: first.attemptEpoch.toString() };
      await sandboxExecutionLifecycle.restoring({
        run_id: first.runId,
        attempt_epoch: sandboxAttempt.attemptEpoch,
        session_id: sessionId,
      });
      const input = {
        ...scope,
        sandboxAttempt,
        title: "demo",
        filename: "demo.txt",
        workspacePath: "/workspace/demo.txt",
        assetId: randomUUID(),
        revisionId: randomUUID(),
        idempotencyKey: identifier("file"),
        mediaType: "text/plain",
        sizeBytes: 3,
        sha256: "a".repeat(64),
      };
      const file = await publishSessionFile(input);
      assert.deepEqual(await readWorkspaceCheckout(sandboxAttempt), [
        {
          id: file.id,
          workspace_path: file.workspace_path,
          path_generation: file.path_generation,
          etag: file.etag,
          sha256: file.sha256,
          size: file.size,
        },
      ]);
      const deletion = {
        ...scope,
        sandboxAttempt,
        fileId: file.id,
        workspacePath: file.workspace_path,
        writerId: first.runId,
        expectedPathGeneration: file.path_generation,
        expectedEtag: file.etag,
      };
      const stale = (e: unknown) => e instanceof ConflictError && e.code === "workspace_writer_superseded";
      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, first.runId));
      const owner = await acquireRunLease(sessionId, first.runId);
      await assert.rejects(publishSessionFile(input), stale);
      await assert.rejects(deleteWorkspaceSessionFile(deletion), stale);
      await finishAgentRun({ ...owner, status: "completed" });
      await releaseRun(owner);
      const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      await claimAgentRunOperation({
        sessionId,
        providerId: "test-provider",
        model: "test-model",
        requestId: identifier("req"),
        expectedRevision: Number(thread.historyRevision),
        operation: "submit-message",
        inputMessage: {
          id: identifier("msg"),
          role: "user",
          content: { version: 2, parts: [{ type: "text", text: "next" }] },
        },
      });
      await assert.rejects(
        deleteWorkspaceSessionFile({
          ...deletion,
          sandboxAttempt: { runId: first.runId, attemptEpoch: owner.attemptEpoch.toString() },
        }),
        stale,
      );
    } finally {
      await getDb().delete(assetClaimIntents).where(eq(assetClaimIntents.ownerType, "session_file"));
      await cleanup(sessionId);
    }
  },
);

test(
  "completed steps survive owner loss and finalization updates the same assistant item",
  { skip: !enabled },
  async () => {
    const { sessionId } = await createSession();
    try {
      const claim = await claimSubmit(sessionId);
      if (claim.duplicate) throw new Error("owner-loss fixture requires a newly admitted Turn");
      await freezeClaimedModelStep(claim);
      const id = identifier("assistant");
      const content = {
        version: 2 as const,
        parts: [
          {
            type: "tool-bash",
            toolCallId: "call-1",
            state: "output-available",
            input: { command: "pwd" },
            output: "/workspace",
          },
        ],
      };
      await persistCompletedStep(lease(claim), id, content);
      const [item] = await getDb().select().from(threadItems).where(eq(threadItems.id, id));
      assert.deepEqual(item?.content.parts, content.parts);
      const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      assert.equal(thread?.selectedItemId, id);
      await getDb()
        .update(turnLeases)
        .set({ expiresAt: new Date(0) })
        .where(eq(turnLeases.turnId, claim.runId));
      const replacement = await acquireRunLease(sessionId, claim.runId);
      const replacementBoundary = recoveryBoundary(claim);
      await persistTurnRecoveryBoundary(replacement, {
        ...replacementBoundary,
        sessionId,
      });
      await startModelStep({
        ...replacement,
        settingsRevision: claim.stepSettings.revision,
        stepNumber: 0,
        recoveryExecution: {
          reasoningEffort: replacementBoundary.snapshot.execution.reasoningEffort,
          authorizationMode: replacementBoundary.snapshot.execution.authorizationMode,
          instructions: replacementBoundary.snapshot.execution.instructions,
          providerBinding: replacementBoundary.snapshot.execution.providerBinding,
        },
      });
      await assert.rejects(
        persistCompletedStep(lease(claim), id, { version: 2, parts: [] }),
        (error) => error instanceof ConflictError,
      );
      const history = await listMessages(sessionId);
      assert.deepEqual(history.find((message) => message.id === id)?.content.parts, content.parts);
      await finalizeAgentRunJournal({
        ...replacement,
        parts: [],
        aborted: false,
        status: "completed",
        message: {
          id,
          status: "ok",
          content: { version: 2, parts: [...content.parts, { type: "text", text: "final" }] },
        },
      });
      const [done] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      assert.equal(done?.itemSequence, thread?.itemSequence);
      assert.equal(done?.selectedItemId, id);
      const [saved] = await getDb().select().from(threadItems).where(eq(threadItems.id, id));
      assert.equal(saved?.content.parts.length, 2);
    } finally {
      await cleanup(sessionId);
    }
  },
);

test("UI pages walk backwards on one branch while execution can read its entire path", { skip: !enabled }, async () => {
  const { sessionId } = await createSession();
  const ids: string[] = [];
  try {
    for (let i = 0; i < 88; i++) {
      const item = await createMessage({
        sessionId,
        role: "user",
        content: { version: 2, parts: textParts(String(i)) },
        parentMessageId: ids.at(-1),
        select: true,
      });
      ids.push(item.id);
    }
    const sibling = await createMessage({
      sessionId,
      role: "assistant",
      content: { version: 2, parts: textParts("other branch") },
      parentMessageId: ids[46],
      branchIndex: 1,
    });
    const latest = await getSession(sessionId);
    assert.deepEqual(
      latest.messages.map((m) => m.id),
      ids.slice(48),
    );
    assert.equal(latest.history_cursor, ids[47]);
    const older = await getSessionHistory(sessionId, latest.history_cursor!);
    assert.deepEqual(
      older.messages.map((m) => m.id),
      ids.slice(8, 48),
    );
    assert.deepEqual(
      older.branches[0]?.candidates.map((c) => c.leaf_message_id),
      [ids.at(-1), sibling.id],
    );
    const oldest = await getSessionHistory(sessionId, older.history_cursor!);
    assert.deepEqual(
      oldest.messages.map((m) => m.id),
      ids.slice(0, 8),
    );
    assert.equal(oldest.history_cursor, null);
    assert.deepEqual(
      (await listMessages(sessionId)).map((m) => m.id),
      ids,
    );
    await assert.rejects(getSessionHistory("other-thread", ids[0]!), /not found/);
    const large = await createMessage({
      sessionId,
      role: "assistant",
      content: { version: 2, parts: textParts("界".repeat(360000)) },
      parentMessageId: ids.at(-1),
      select: true,
    });
    const single = await getSession(sessionId);
    assert.deepEqual(
      single.messages.map((m) => m.id),
      [large.id],
    );
    assert.equal(single.history_cursor, ids.at(-1));
    assert.deepEqual(
      (await getSessionHistory(sessionId, latest.history_cursor!)).messages.map((m) => m.id),
      ids.slice(8, 48),
    );
    // A corrupt parent that points forward must fail closed at the execution boundary.
    await getDb().update(threadItems).set({ parentItemId: large.id }).where(eq(threadItems.id, ids[0]!));
    await assert.rejects(listMessages(sessionId), /missing or unordered parent/);
  } finally {
    await deleteSession(sessionId);
  }
});
