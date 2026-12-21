import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createPluginSnapshot, toPersistedTurnPluginSnapshot } from "@repo/agent-plugins";
import {
  AgentTreeController,
  canonicalDigest,
  createWorkflowManifest,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  SessionCommands,
  StoredRuntimeSession,
} from "@repo/runtime-core";
import {
  RUNTIME_SESSION_COMMIT_RESCAN_MS,
  HostTransitions,
  admitAndReceive,
  cancelTurn,
  toRuntimeSessionCommit,
  transition,
} from "@repo/runtime-core/testing";

import { createAgentsRoutes } from "../../api/http/routes/agents.js";
import type { SandboxExecutionReconcilerDependencies } from "../../application/agent/runs/sandbox-reconciliation.js";
import { trackModelRunSettings } from "../../application/model-run-settings.js";
import { runs as runsService } from "../../bootstrap/runs.js";
import { sessions as sessionsService } from "../../bootstrap/sessions.js";
import { createTurnHost } from "../../bootstrap/turn-host.js";
import { RuntimeSandboxAdapter } from "../clients/sandbox.js";
import { CLOUD_EXECUTION_ENVIRONMENT } from "../host/adapters/cloud-tools.js";
import { cancelRun, registerRunController, releaseRun } from "../host/runs/lease.js";
import { sandboxExecutionLifecycle, reconcileSandboxExecutions } from "../host/runs/sandbox-executions.js";
import { coordinateCloudWorkspaceUserEdit } from "../host/workspace/cloud-workspace-edit.js";
import { canvasTurnActor } from "./delegation.js";
import { closeSql, getDb, getSql } from "./index.js";
import { releaseRunLease } from "./ownership.js";
import {
  bootCloudTurn,
  claimSessionTurn,
  claimCloudTurnRecovery,
  currentModelRunSettings,
  latestTurnRecoveryBoundary,
  listPendingSessions,
  parkTurnAttempt,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  requestAgentRunCancellation,
  settleInterruptedTurnRecovery,
  settleSessionTurnAttempt,
} from "./physical.js";
import { PostgresRuntimeSessionJournal } from "./session-journal.js";
import { listenModelRunSettings } from "./settings-listener.js";

const { resumeClaimedAgentRun, acceptAgentRunInput } = runsService;
const {
  deleteSession,
  openDelegatedSession,
  createSession,
  getSession,
  getSessionTitles,
  getSessionRecord,
  submitSessionInteractionResponse,
  updateSessionAuthorizationMode,
  updateSessionModel,
} = sessionsService;

const enabled = process.env.RUNTIME_POSTGRES_INTEGRATION === "1";

after(async () => {
  if (enabled) await closeSql();
});

test("PostgreSQL Session journal commits once and projects the same Session facts", { skip: !enabled }, async () => {
  // The server initializes Drizzle before handling requests. Drizzle changes the
  // shared postgres.js serializers, so exercise the journal in that exact order.
  getDb();
  const journal = new PostgresRuntimeSessionJournal();
  const sessionId = `session-${randomUUID()}`;
  const turnId = `turn-${randomUUID()}`;
  const startedAt = "2026-12-02T00:00:00.000Z";
  try {
    await journal.createSession({
      sessionId,
      settings: {
        providerId: "provider",
        model: "model",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
      },
      createdAt: startedAt,
    });
    const reader = new StoredRuntimeSession(sessionId, journal);
    const start = toRuntimeSessionCommit(
      transition([
        { type: "session.started", data: {} },
        { type: "delivery.admitted", data: { deliveryId: "mail" } },
      ]),
      {
        at: startedAt,
        commitId: "start",
      },
    );
    const first = await journal.append(sessionId, 0, start);
    assert.equal(first.type, "committed");
    assert.equal(first.projection.position, 1);
    assert.equal(first.projection.view.session.status, "open");

    const remoteReader = new StoredRuntimeSession(sessionId, new PostgresRuntimeSessionJournal());
    assert.equal((await remoteReader.load()).position, 1);

    const turn = toRuntimeSessionCommit(
      transition([
        {
          type: "turn.started",
          data: { turnId, cause: { policy: "test" }, follows: null },
        },
      ]),
      { at: "2026-12-02T00:00:01.000Z", commitId: "turn" },
    );
    const second = await journal.append(sessionId, 1, turn);
    assert.equal(second.projection.position, 2);
    assert.equal(second.projection.view.turns[turnId]?.status, "running");

    assert.equal((await reader.load()).view, second.projection.view);
    assert.equal(second.projection.view.deliveries.mail?.introducedAt, 0);
    assert.equal(second.projection.view.deliveries.mail, first.projection.view.deliveries.mail);
    assert.equal(first.projection.view.turns[turnId], undefined);
    assert.equal((await journal.load(sessionId, 1)).view.turns[turnId], undefined);
    const duplicate = await journal.append(sessionId, 0, start);
    assert.equal(duplicate.type, "already-committed");
    assert.equal(duplicate.projection.position, 2);

    const [persistedTurn] = await getSql()<
      {
        id: string;
        introduced_position: number;
        introduced_index: number;
      }[]
    >`
        SELECT id, introduced_position, introduced_index
        FROM session_turns
        WHERE session_id = ${sessionId}
      `;
    assert.deepEqual(
      persistedTurn && {
        ...persistedTurn,
        introduced_position: Number(persistedTurn.introduced_position),
        introduced_index: Number(persistedTurn.introduced_index),
      },
      { id: turnId, introduced_position: 1, introduced_index: 0 },
    );

    const modelRunId = `${turnId}:model:0`;
    const modelStarted = toRuntimeSessionCommit(
      transition([
        {
          type: "model.requested",
          scope: { turnId, modelRunId },
          data: { owner: { turnId }, modelRunId, settingsRevision: 1 },
        },
        {
          type: "model.started",
          scope: { turnId, modelRunId },
          data: { attempt: 0, modelId: "model", modelRunId },
        },
      ]),
      { at: "2026-12-02T00:00:02.000Z", commitId: "model-started" },
    );
    await journal.append(sessionId, 2, modelStarted);
    const modelSettled = toRuntimeSessionCommit(
      transition([
        {
          type: "content.completed",
          scope: { turnId, modelRunId },
          data: { kind: "text", partId: "answer", phase: "reply", value: "OK" },
        },
        {
          type: "model.settled",
          scope: { turnId, modelRunId },
          data: { finishReason: "stop", modelRunId, outcome: "completed" },
        },
      ]),
      { at: "2026-12-02T00:00:03.000Z", commitId: "model-settled" },
    );
    await journal.append(sessionId, 3, modelSettled);
    assert.equal((await journal.load(sessionId)).view.contentParts.answer?.value, "OK");

    assert.deepEqual(
      await journal.appendSettings(sessionId, {
        providerId: "provider",
        model: "model-2",
        reasoningEffort: "high",
        authorizationMode: "risk-based-approval",
      }),
      { wake: false },
    );

    const ownedSessionId = `session-${randomUUID()}`;
    const ownedTurnId = `turn-${randomUUID()}`;
    const ownedStartedAt = new Date().toISOString();
    await journal.createSession({
      sessionId: ownedSessionId,
      settings: {
        authorizationMode: "ask-for-approval",
        model: "model",
        providerId: "provider",
        reasoningEffort: "medium",
      },
      createdAt: ownedStartedAt,
    });
    const owned = new StoredRuntimeSession(ownedSessionId, journal);
    const ownedStart = await owned.startTurnAttempt(
      { at: ownedStartedAt, commitId: "owned-turn:start" },
      {
        attemptEpoch: 0,
        historyRevision: 0,
        operation: "delivery",

        settingsRevision: 1,
        startedAt: ownedStartedAt,
        status: "running",
        turnId: ownedTurnId,
      },
      (view) =>
        admitAndReceive(view, {
          delivery: {
            deliveryId: "owned-delivery",
            parts: [{ kind: "text", text: "run" }],
            principal: { id: "user", type: "user" },
            source: { channel: "chat" },
          },
          turnId: ownedTurnId,
        }),
    );
    if (ownedStart.type === "replayed") assert.fail("fresh Turn attempt unexpectedly replayed");
    assert.deepEqual(await getSessionTitles([ownedSessionId, sessionId]), {
      [ownedSessionId]: "run",
      [sessionId]: null,
    });
    const recoveryBoundary = await initialBoundary(ownedSessionId, ownedTurnId, ownedStart.projection.position);
    assert.equal(recoveryBoundary.historyRevision, 1);
    const [storedBoundary] = await getSql()<
      { commit_position: number; history_revision: number }[]
    >`SELECT commit_position, history_revision
      FROM session_turn_recovery_boundaries
      WHERE session_id = ${ownedSessionId} AND turn_id = ${ownedTurnId}`;
    assert.deepEqual(
      storedBoundary && {
        commit_position: Number(storedBoundary.commit_position),
        history_revision: Number(storedBoundary.history_revision),
      },
      { commit_position: 0, history_revision: 1 },
    );
    await journal.appendSettings(ownedSessionId, {
      providerId: "provider",
      model: "model",
      reasoningEffort: "high",
      authorizationMode: "ask-for-approval",
    });
    const resumedModel = "owned-model";
    await owned.forTurnAttempt(ownedTurnId, 0).transition({ at: ownedStartedAt, commitId: "model-revision-2" }, () =>
      transition([
        {
          type: "model.requested",
          data: { modelRunId: resumedModel, owner: { turnId: ownedTurnId }, settingsRevision: 2 },
        },
        { type: "model.started", data: { modelRunId: resumedModel, modelId: "model", attempt: 0 } },
      ]),
    );
    const nextBoundary = await persistTurnRecoveryBoundary(
      { sessionId: ownedSessionId, runId: ownedTurnId, attemptEpoch: 0n },
      {
        ...recoveryBoundary,
        modelRunId: resumedModel,
        historyRevision: (await owned.load()).position,
      },
    );
    assert.equal(nextBoundary.settingsRevision, 2n);
    const boundSettings = await currentModelRunSettings(
      { sessionId: ownedSessionId, runId: ownedTurnId, attemptEpoch: 0n },
      Number(nextBoundary.settingsRevision),
    );
    assert.equal(boundSettings.reasoningEffort, "high");
    await owned
      .forTurnAttempt(ownedTurnId, 0)
      .transition({ at: new Date().toISOString(), commitId: "owned-turn:current-writer" }, (view) =>
        SessionCommands.admitTurnInput(view, {
          turnId: ownedTurnId,
          deliveryId: "owned-follow-up",
          mode: "follow-up",
          parts: [{ kind: "text", text: "current" }],
          principal: { id: "user", type: "user" },
        }),
      );
    await getSql()`
        UPDATE session_turn_leases
        SET expires_at = ${new Date(0).toISOString()}
        WHERE session_id = ${ownedSessionId} AND turn_id = ${ownedTurnId} AND attempt_epoch = 0
      `;
    await assert.rejects(
      owned
        .forTurnAttempt(ownedTurnId, 0)
        .transition({ at: new Date().toISOString(), commitId: "owned-turn:expired-writer" }, (view) =>
          SessionCommands.admitTurnInput(view, {
            turnId: ownedTurnId,
            deliveryId: "expired-follow-up",
            mode: "follow-up",
            parts: [{ kind: "text", text: "expired" }],
            principal: { id: "user", type: "user" },
          }),
        ),
      /lost physical Turn ownership/,
    );
    const settle = () =>
      owned.settleTurnAttempt(
        { at: "2026-12-02T00:00:03.000Z", commitId: "owned-turn:settle" },
        {
          attemptEpoch: 0,
          endedAt: "2026-12-02T00:00:03.000Z",
          status: "cancelled",
          turnId: ownedTurnId,
        },
        (view) => cancelTurn(view, ownedTurnId, "test-complete"),
      );
    await assert.rejects(settle(), /lost physical Turn ownership/);
    assert.equal((await owned.load()).view.turns[ownedTurnId]?.status, "running");
    await getSql()`UPDATE session_turn_leases SET expires_at=NOW() + INTERVAL '1 minute'
      WHERE session_id=${ownedSessionId} AND turn_id=${ownedTurnId} AND attempt_epoch=0`;
    await settle();
    const [ownedAttempt] = await getSql()<
      {
        semantic_status: string;
        semantic_outcome: string;
        physical_status: string;
      }[]
    >`
        SELECT t.status AS semantic_status, t.outcome AS semantic_outcome, a.status AS physical_status
        FROM session_turns t
        JOIN session_turn_attempts a ON a.session_id=t.session_id AND a.turn_id=t.id
        WHERE t.session_id=${ownedSessionId} AND t.id=${ownedTurnId}
      `;
    assert.deepEqual(ownedAttempt, {
      semantic_status: "settled",
      semantic_outcome: "cancelled",
      physical_status: "cancelled",
    });
    await getSql()`DELETE FROM sessions WHERE id = ${ownedSessionId}`;
    // Reusing a request id can recreate the product Session following deletion.
    // An older context must read the new journal even at the same wall clock time.
    await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    const other = new PostgresRuntimeSessionJournal();
    await other.createSession({
      sessionId,
      createdAt: startedAt,
      settings: {
        providerId: "provider",
        model: "model",
        authorizationMode: "ask-for-approval",
      },
    });
    await other.append(
      sessionId,
      0,
      toRuntimeSessionCommit(
        transition([
          { type: "session.started", data: {} },
          { type: "delivery.admitted", data: { deliveryId: "replacement" } },
        ]),
        { at: startedAt, commitId: "replacement" },
      ),
    );
    assert.deepEqual(Object.keys((await remoteReader.load()).view.deliveries), ["replacement"]);
  } finally {
    await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
  }
});

function initialBoundary(sessionId: string, turnId: string, position: number, attemptEpoch = 0n) {
  return persistTurnRecoveryBoundary(
    { sessionId, runId: turnId, attemptEpoch },
    {
      sessionId,
      historyRevision: position,
      historyDigest: "1".repeat(64),
      instructionDigest: "2".repeat(64),
      toolCatalogDigest: "3".repeat(64),
      workspaceDigest: "4".repeat(64),
      compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
      remoteBinding: null,
      snapshot: {
        execution: {
          operation: "delivery",
          contextSourceDigest: "context",
          contextSelection: null,
          instructions: null,
          providerBinding: { id: "provider", model: "model", supportsImageInput: false },
        },
      },
    },
  );
}

function submission(session: Awaited<ReturnType<typeof getSessionRecord>>) {
  return {
    requestId: randomUUID(),
    session,
    expectedRevision: 0,
    operation: "submit-message",
    principal: { type: "user", id: "user" },
    source: { channel: "chat" },
    parts: [{ kind: "text", text: "hello" }],
    recoverySnapshot: {
      execution: {
        operation: "delivery",
        contextSourceDigest: "context",
        contextSelection: null,
        instructions: null,
        providerBinding: { id: "provider", model: "model", supportsImageInput: false },
      },
    },
  } as const satisfies Parameters<typeof claimSessionTurn>[0];
}

test(
  "program checkpoints replace the prior batch atomically and never enter the session stream",
  { skip: !enabled },
  async () => {
    const sessionId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
    });
    try {
      const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
      assert.ok("token" in claim);
      const { token } = claim;
      const turnId = token.runId;
      const session = new StoredRuntimeSession(sessionId, journal);
      const epoch = Number(token.attemptEpoch);
      const execution = new HostTransitions(
        session.forTurnAttempt(turnId, epoch),
        turnId,
        epoch,
        "catalog",
        "policy",
        ":workspace",
        "1",
        "ask-for-approval",
        CLOUD_EXECUTION_ENVIRONMENT,
      );
      await execution.beginModelRun({ modelId: "model", stepNumber: 0, settingsRevision: 1 });
      // The product owns the display name. Recovery must follow the issued tool policy.
      const program = createWorkflowManifest({ name: "compose_tools" });
      const call = {
        callId: "compose",
        name: program.name,
        toolMetadata: program.tool!.metadata,
        input: { js: "return 1" },
        ordinal: 0,
      };
      await execution.recordModelRun({
        stepNumber: 0,
        outcome: "completed",
        finishReason: "tool-calls",
        parts: [{ type: "call", call }],
      });
      const cursor = { callId: call.callId, signingKey: randomUUID(), continuation: randomUUID() };
      function batch(index: number) {
        return [
          {
            callId: "read-" + index,
            owner: { callId: call.callId },
            executionOwner: "runtime" as const,
            catalogRevision: "catalog",
            capability: { kind: "tool" as const, name: "web_search" },
            input: { query: "example" },
            ordinal: index,
            program: { interruptionId: "iteration-" + index, cursorDigest: canonicalDigest(cursor) },
          },
        ];
      }
      await execution.requestProgramCalls(cursor, batch(0));
      const restarted = new PostgresRuntimeSessionJournal();
      assert.deepEqual(await restarted.loadProgramCursor(sessionId, call.callId), cursor);
      await execution.settleCallWithoutExecution({
        callId: "read-0",
        outcome: "completed",
        output: {},
        modelOutput: { type: "json", value: null },
        source: "journal-native",
      });
      await assert.rejects(execution.requestProgramCalls({ ...cursor, continuation: "bad" }, batch(1)), /checkpoint/);
      assert.deepEqual(await restarted.loadProgramCursor(sessionId, call.callId), cursor);
      assert.equal((await restarted.load(sessionId)).view.calls["read-1"], undefined);
      cursor.continuation = randomUUID();
      await execution.requestProgramCalls(cursor, batch(1));
      assert.deepEqual(await restarted.loadProgramCursor(sessionId, call.callId), cursor);
      const rows = await getSql()`SELECT line_json FROM session_commits WHERE session_id=${sessionId}`;
      assert.ok(!JSON.stringify(rows).includes(cursor.signingKey));
      assert.ok(!JSON.stringify(rows).includes(cursor.continuation));
      await execution.settleCallWithoutExecution({
        callId: "read-1",
        outcome: "rejected",
        source: "policy",
        reason: "denied",
      });
      await execution.settleCallWithoutExecution({
        callId: call.callId,
        outcome: "failed",
        source: "journal-native",
        modelOutput: { type: "error-text", value: "denied" },
        reason: "denied",
      });
      assert.equal(await restarted.loadProgramCursor(sessionId, call.callId), undefined);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
    }
  },
);

test("a mode change withdraws a parked approval and admits one recovery", { skip: !enabled }, async () => {
  const sessionId = randomUUID();
  const journal = new PostgresRuntimeSessionJournal();
  await journal.createSession({
    sessionId,
    settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
  });
  try {
    const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
    assert.ok("token" in claim);
    const { token } = claim;
    const turnId = token.runId;
    const session = new StoredRuntimeSession(sessionId, journal);
    const epoch = Number(token.attemptEpoch);
    const execution = new HostTransitions(
      session.forTurnAttempt(turnId, epoch),
      turnId,
      epoch,
      "catalog",
      "policy",
      ":workspace",
      "1",
      "ask-for-approval",
      CLOUD_EXECUTION_ENVIRONMENT,
    );
    await execution.beginModelRun({ modelId: "model", stepNumber: 0, settingsRevision: 1 });
    const call = { callId: "open", name: "browser__open", input: { url: "https://example.test/" }, ordinal: 0 };
    await execution.recordModelRun({
      stepNumber: 0,
      outcome: "completed",
      finishReason: "tool-calls",
      parts: [{ type: "call", call }],
    });
    await execution.planCallExecution({
      action: call.input,
      authority: {},
      effectClass: "write",
      callId: call.callId,
      operationId: call.callId,
      policy: "policy",
      decision: {
        type: "approval",
        interactionId: "approval",
        subjectRevision: 1,
        request: { kind: "approval", prompt: "Open?" },
      },
    });
    const { position } = await session.load();
    const boundary = await initialBoundary(sessionId, turnId, position, token.attemptEpoch);
    await parkTurnAttempt(token, boundary);
    await releaseRunLease(token);
    assert.equal((await claimCloudTurnRecovery(turnId))?.state, "stable");
    const results = await Promise.all([
      updateSessionAuthorizationMode(sessionId, "full-access"),
      updateSessionAuthorizationMode(sessionId, "full-access"),
    ]);
    const { view } = await session.load();
    assert.equal(view.interactions.approval?.outcome, "withdrawn");
    assert.equal(view.calls.open?.outcome, "rejected");
    assert.deepEqual(Object.keys(view.attempts), []);
    assert.deepEqual(Object.keys(view.effects), []);
    assert.equal(view.position, position + 1);
    assert.deepEqual(results.map((result) => result.wake).sort(), [false, true]);
    assert.ok((await listPendingSessions()).some(({ id }) => id === sessionId));
    const recovered = await claimCloudTurnRecovery(turnId);
    assert.equal(recovered?.state, "claimed");
    assert.equal(await claimCloudTurnRecovery(turnId), null);
  } finally {
    await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
  }
});

test(
  "a history edit addresses the displayed user Delivery, regeneration addresses its assistant Turn",
  { skip: !enabled },
  async () => {
    const sessionId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
    });
    try {
      const session = await getSessionRecord(sessionId);
      const first = await claimSessionTurn(submission(session));
      assert.ok("token" in first);
      await settleSessionTurnAttempt(first.token, { status: "cancelled", reason: "replace" });
      await releaseRunLease(first.token);
      const loaded = await journal.load(sessionId);
      const [user] = Object.values(loaded.view.deliveries);
      const edit = await claimSessionTurn({
        ...submission(session),
        operation: "edit-message",
        messageId: user!.deliveryId,
        expectedRevision: loaded.position,
        parts: [{ kind: "text", text: "edited" }],
      });
      assert.ok("token" in edit);
      await settleSessionTurnAttempt(edit.token, { status: "cancelled", reason: "regenerate" });
      await releaseRunLease(edit.token);
      const afterEdit = await journal.load(sessionId);
      const request = submission(session);
      const regenerate = await claimSessionTurn({
        ...request,
        operation: "regenerate-message",
        messageId: edit.token.runId,
        parts: undefined,
        expectedRevision: afterEdit.position,
        recoverySnapshot: {
          ...request.recoverySnapshot,
          execution: { ...request.recoverySnapshot.execution, operation: "regenerate" },
        },
      });
      assert.ok("token" in regenerate);
      const { view } = await journal.load(sessionId);
      const replacement = view.turns[regenerate.token.runId]!;
      assert.equal(replacement.follows, null);
      assert.equal(view.turns[edit.token.runId]?.follows, null);
      assert.ok("deliveryId" in replacement.cause);
      assert.deepEqual(view.deliveries[replacement.cause.deliveryId]?.parts, [{ kind: "text", text: "edited" }]);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

test("racing submissions can launch only the transaction winner", { skip: !enabled, timeout: 10000 }, async (t) => {
  const journal = new PostgresRuntimeSessionJournal();
  const sessionId = randomUUID();
  await journal.createSession({
    sessionId,
    settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
  });
  try {
    const session = await getSessionRecord(sessionId);
    const request = submission(session);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let proposals = 0;
    const append = PostgresRuntimeSessionJournal.prototype.appendWithTurnAttempt;
    t.mock.method(
      PostgresRuntimeSessionJournal.prototype,
      "appendWithTurnAttempt",
      async function (this: PostgresRuntimeSessionJournal, ...args: Parameters<typeof append>) {
        if (args[0] === sessionId) {
          if (++proposals === 2) release();
          await ready;
        }
        return append.apply(this, args);
      },
    );
    const claims = await Promise.all([claimSessionTurn(request), claimSessionTurn(request)]);
    assert.equal(claims.filter((claim) => claim.acquired).length, 1);
    assert.equal((await claimSessionTurn(request)).acquired, false);
    assert.equal(claims.filter((claim) => "token" in claim).length, 1);
    await assert.rejects(claimSessionTurn({ ...request, parts: [] }), { code: "request_id_conflict" });
    await assert.rejects(claimSessionTurn(submission(session)), { code: "history_revision_conflict" });
    const { view } = await journal.load(sessionId);
    assert.equal(Object.keys(view.turns).length, 1);
    assert.equal(Object.keys(view.deliveries).length, 1);
    const rows = await getSql()`SELECT attempt_epoch FROM session_turn_attempts WHERE session_id=${sessionId}`;
    assert.equal(rows.length, 1);
  } finally {
    await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
  }
});

test(
  "a remote journal reader observes committed input and releases its idle subscription on abort",
  { skip: !enabled, timeout: 10000 },
  async () => {
    const journal = new PostgresRuntimeSessionJournal();
    const sessionId = randomUUID();
    const controller = new AbortController();
    const reader = journal.subscribe(sessionId, 0, controller.signal);
    try {
      await journal.createSession({
        sessionId,
        settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      });
      const session = new StoredRuntimeSession(sessionId, new PostgresRuntimeSessionJournal());
      const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
      assert.ok("token" in claim);
      assert.equal((await reader.next()).value?.facts[0]?.type, "session.started");
      const pending = reader.next();
      await session.transition({ at: new Date().toISOString(), commitId: "input" }, (view) =>
        SessionCommands.admitTurnInput(view, {
          turnId: claim.token.runId,
          deliveryId: "followup",
          mode: "follow-up",
          principal: { type: "user", id: "user" },
          parts: [{ kind: "text", text: "changed" }],
        }),
      );
      assert.equal((await pending).value?.facts[0]?.type, "delivery.admitted");
      const idle = reader.next();
      controller.abort();
      assert.equal((await idle).done, true);
    } finally {
      controller.abort();
      await reader.return();
      await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
    }
  },
);

test(
  "[journal conformance] rescans the final commit when its PostgreSQL wake notification is lost",
  { skip: !enabled, timeout: RUNTIME_SESSION_COMMIT_RESCAN_MS + 10_000 },
  async () => {
    const journal = new PostgresRuntimeSessionJournal();
    const sessionId = `rescan-${randomUUID()}`;
    const controller = new AbortController();
    const reader = journal.subscribe(sessionId, 0, controller.signal);
    try {
      await journal.createSession({
        sessionId,
        settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      });
      const commit = toRuntimeSessionCommit(transition([{ type: "session.started", data: {} }]), {
        at: new Date().toISOString(),
        commitId: "final-without-notify",
      });
      const pending = reader.next();
      await delay(100);

      const sql = getSql();
      await sql.begin(async (transaction) => {
        await transaction`
          INSERT INTO session_commits (session_id, position, commit_id, digest, line_json, committed_at)
          VALUES (${sessionId}, 0, ${commit.commitId}, ${commit.digest},
            ${JSON.stringify(commit.line)}::text::jsonb, ${commit.line.at})
        `;
        await transaction`
          UPDATE sessions SET next_commit_position = 1, updated_at = ${commit.line.at}
          WHERE id = ${sessionId}
        `;
      });

      assert.equal((await pending).value?.facts[0]?.type, "session.started");
      const idle = reader.next();
      controller.abort();
      assert.equal((await idle).done, true);
    } finally {
      controller.abort();
      await reader.return();
      await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
    }
  },
);

test(
  "[journal conformance] burst replay hands off to live subscription without loss or duplicate",
  { skip: !enabled, timeout: 10000 },
  async () => {
    const sessionId = `burst-${randomUUID()}`;
    const controller = new AbortController();
    const journal = new PostgresRuntimeSessionJournal();
    try {
      await journal.createSession({
        sessionId,
        settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      });
      const session = new StoredRuntimeSession(sessionId, journal);
      await session.transition({ at: new Date().toISOString(), commitId: "burst-start" }, () =>
        transition([{ type: "session.started", data: {} }]),
      );
      const burstSize = 80;
      for (let index = 0; index < burstSize; index++) {
        await session.transition({ at: new Date().toISOString(), commitId: `burst-${index}` }, () =>
          transition([{ type: "delivery.admitted", data: { deliveryId: `burst-${index}` } }]),
        );
      }

      const reader = new PostgresRuntimeSessionJournal().subscribe(sessionId, 0, controller.signal);
      const replayed: string[] = [];
      for (let index = 0; index < burstSize + 1; index++) {
        const line = (await reader.next()).value;
        if (line?.facts[0]?.type === "delivery.admitted") replayed.push(line.facts[0].data.deliveryId);
      }
      assert.deepEqual(
        replayed,
        Array.from({ length: burstSize }, (_, index) => `burst-${index}`),
      );

      const live = reader.next();
      await session.transition({ at: new Date().toISOString(), commitId: "burst-live" }, () =>
        transition([{ type: "delivery.admitted", data: { deliveryId: "burst-live" } }]),
      );
      assert.deepEqual((await live).value?.facts[0], {
        type: "delivery.admitted",
        data: { deliveryId: "burst-live" },
      });
      const idle = reader.next();
      controller.abort();
      assert.equal((await idle).done, true);
      await reader.return();
    } finally {
      controller.abort();
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

test(
  "[journal conformance] concurrent writers preserve one owner and every admitted delivery",
  { skip: !enabled },
  async () => {
    const sessionId = `concurrent-${randomUUID()}`;
    const turnId = `turn-${randomUUID()}`;
    const journal = new PostgresRuntimeSessionJournal();
    const session = new StoredRuntimeSession(sessionId, journal);
    const at = new Date().toISOString();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      createdAt: at,
    });
    try {
      await session.startTurnAttempt(
        { at, commitId: "concurrent-turn-started" },
        {
          attemptEpoch: 0,
          historyRevision: 0,
          operation: "delivery",

          settingsRevision: 1,
          startedAt: at,
          status: "running",
          turnId,
        },
        (view) =>
          admitAndReceive(view, {
            delivery: {
              deliveryId: "initial",
              parts: [{ kind: "text", text: "start" }],
              principal: { id: "user", type: "user" },
              source: { channel: "chat" },
            },
            turnId,
          }),
      );

      const writerCount = 16;
      await Promise.all(
        Array.from({ length: writerCount }, (_, index) =>
          new StoredRuntimeSession(sessionId, new PostgresRuntimeSessionJournal())
            .forTurnAttempt(turnId, 0)
            .transition({ at, commitId: `concurrent-writer-${index}` }, (view) =>
              SessionCommands.admitTurnInput(view, {
                turnId,
                deliveryId: `concurrent-delivery-${index}`,
                mode: "follow-up",
                parts: [{ kind: "text", text: `input-${index}` }],
                principal: { id: "user", type: "user" },
              }),
            ),
        ),
      );

      const projection = await session.load();
      assert.equal(projection.position, writerCount + 1);
      assert.equal(
        Object.keys(projection.view.deliveries).filter((id) => id.startsWith("concurrent-delivery-")).length,
        writerCount,
      );
      const [commits] = await getSql()<Array<{ count: number }>>`
        SELECT count(*)::int AS count FROM session_commits WHERE session_id=${sessionId}
      `;
      assert.equal(commits?.count, writerCount + 1);
      const attempts = await getSql()<Array<{ attempt_epoch: number; status: string }>>`
        SELECT attempt_epoch::int AS attempt_epoch,status
        FROM session_turn_attempts WHERE session_id=${sessionId}
      `;
      assert.deepEqual([...attempts], [{ attempt_epoch: 0, status: "running" }]);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

test(
  "PostgreSQL admits one answer, then one recovery owner regardless of competing wakes",
  { skip: !enabled },
  async () => {
    const sessionId = `session-${randomUUID()}`;
    const turnId = `turn-${randomUUID()}`;
    const journal = new PostgresRuntimeSessionJournal();
    const session = new StoredRuntimeSession(sessionId, journal);
    const at = new Date().toISOString();
    const requester = { principal: { type: "user" as const, id: "user" }, channel: "chat" };
    await journal.createSession({
      sessionId,
      settings: {
        providerId: "provider",
        model: "model",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
      },
      createdAt: at,
    });
    try {
      await session.startTurnAttempt(
        { at, commitId: "start" },
        {
          turnId,
          attemptEpoch: 0,
          historyRevision: 0,
          operation: "delivery",

          settingsRevision: 1,
          startedAt: at,
          status: "running",
        },
        (view) =>
          admitAndReceive(view, {
            delivery: { deliveryId: "request", principal: { type: "user", id: "user" }, parts: [] },
            turnId,
          }),
      );
      const entry = await initialBoundary(sessionId, turnId, (await session.load()).position);
      const plugins = createPluginSnapshot([]);
      await persistAgentRunPluginSnapshot({ sessionId, runId: turnId, attemptEpoch: 0n }, plugins);
      const question = async (attemptEpoch: number, interactionId = `question-${attemptEpoch}`) => {
        await session.forTurnAttempt(turnId, attemptEpoch).transition({ at, commitId: interactionId }, () =>
          transition([
            {
              type: "interaction.opened",
              data: {
                interactionId,
                subject: { turnId },
                subjectRevision: 1,
                request: { kind: "question", prompt: "Continue?" },
              },
            },
          ]),
        );
        return { interactionId, idempotencyKey: interactionId, subjectRevision: 1, value: { text: "yes" } };
      };
      const live = await question(0, "live");
      const refused = await submitSessionInteractionResponse(sessionId, live, {
        ...requester,
        principal: { type: "user", id: "outsider" },
      });
      assert.equal(refused.outcome, "refused");
      assert.equal(refused.wake, false);
      const answered = await submitSessionInteractionResponse(sessionId, live, requester);
      assert.equal(answered.wake, true);
      assert.equal(await claimCloudTurnRecovery(turnId), null);
      assert.equal((await session.load()).view.interactions[live.interactionId]?.status, "settled");
      const first = await question(0);
      const postWrite = { ...entry, workspaceDigest: "5".repeat(64), historyRevision: (await session.load()).position };
      await parkTurnAttempt({ sessionId, runId: turnId, attemptEpoch: 0n }, postWrite);
      assert.ok(!(await listPendingSessions()).some((row) => row.id === sessionId));
      const results = await Promise.all([
        submitSessionInteractionResponse(sessionId, first, requester),
        submitSessionInteractionResponse(sessionId, first, requester),
      ]);
      assert.deepEqual(results.map((result) => result.wake).sort(), [false, true]);
      assert.equal(results[0].response_id, results[1].response_id);
      assert.equal((await getSql()`SELECT turn_id FROM session_turn_leases WHERE session_id=${sessionId}`).length, 0);
      assert.equal((await listPendingSessions()).filter((row) => row.id === sessionId).length, 1);
      const claims = await Promise.all([claimCloudTurnRecovery(turnId), claimCloudTurnRecovery(turnId)]);
      assert.equal(claims.filter(Boolean).length, 1);
      const resumed = claims.find((claim) => claim?.state === "claimed");
      if (resumed?.state !== "claimed") assert.fail("answer must make waiting Turn runnable");
      assert.equal(resumed.token.attemptEpoch, 1n);
      assert.deepEqual(await readAgentRunPluginSnapshot(resumed.token), toPersistedTurnPluginSnapshot(plugins));
      const inherited = await latestTurnRecoveryBoundary(sessionId, turnId);
      assert.equal(inherited.workspaceDigest, postWrite.workspaceDigest);
      assert.equal(inherited.historyRevision, postWrite.historyRevision);
      assert.equal(inherited.settingsRevision, entry.settingsRevision);
      assert.equal(inherited.snapshot.execution.operation, "delivery");
      await releaseRunLease({ sessionId, runId: turnId, attemptEpoch: 0n });
      const leases = await getSql()`SELECT attempt_epoch FROM session_turn_leases WHERE session_id = ${sessionId}`;
      assert.equal(Number(leases[0]?.attempt_epoch), 1);
      const replay = await submitSessionInteractionResponse(sessionId, first, requester);
      assert.equal(replay.wake, false);
      const second = await question(1);
      await parkTurnAttempt(
        { sessionId, runId: turnId, attemptEpoch: 1n },
        { ...inherited, historyRevision: (await session.load()).position },
      );
      assert.equal((await submitSessionInteractionResponse(sessionId, second, requester)).wake, true);
      const next = await claimCloudTurnRecovery(turnId);
      assert.equal(next?.state === "claimed" && next.token.attemptEpoch, 2n);
      assert.equal((await submitSessionInteractionResponse(sessionId, first, requester)).wake, false);
      assert.equal((await session.load()).view.interactions[first.interactionId]?.outcome, "accepted");
    } finally {
      await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
    }
  },
);

test(
  "concurrent PostgreSQL queue consumers elect one owner and wake the same parked Turn",
  { skip: !enabled },
  async () => {
    const sessionId = `queue-${randomUUID()}`;
    const journal = new PostgresRuntimeSessionJournal();
    const session = new StoredRuntimeSession(sessionId, journal);
    try {
      await journal.createSession({
        sessionId,
        settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      });
      await session.transition({ at: new Date().toISOString(), commitId: "mail" }, () =>
        transition([
          { type: "session.started", data: {} },
          {
            type: "delivery.admitted",
            data: {
              deliveryId: "mail",
              source: { taskId: "child", callId: "spawn" },
              parts: [{ kind: "text", text: "done" }],
            },
          },
        ]),
      );
      assert.equal(
        (await listPendingSessions()).some(({ id }) => id === sessionId),
        false,
      );
      assert.equal(
        await bootCloudTurn(
          sessionId,
          async () => assert.fail("ineligible mail must not resolve capabilities"),
          async () => assert.fail("no active owner"),
        ),
        null,
      );
      await session.transition({ at: new Date().toISOString(), commitId: "inbox" }, () =>
        transition([
          { type: "delivery.admitted", data: { deliveryId: "queued", parts: [{ kind: "text", text: "test" }] } },
        ]),
      );
      assert.ok((await listPendingSessions()).some(({ id }) => id === sessionId));
      const contenders = await Promise.all(
        Array.from({ length: 16 }, () =>
          bootCloudTurn(
            sessionId,
            async (record) => ({ snapshot: submission(record).recoverySnapshot }),
            async () => {},
          ),
        ),
      );
      const claims = contenders.filter((c) => c !== null);
      assert.equal(claims.length, 1);
      const token = claims[0]!.claim.token;
      // Pause a journal writer between fencing the lease and updating its Turn projection.
      let releaseRecovery!: () => void;
      const writerReady = new Promise<void>((resolve) => {
        releaseRecovery = resolve;
      });
      const [writer, recovery] = await Promise.allSettled([
        getSql()
          .begin(async (tx) => {
            await tx`SELECT id FROM sessions WHERE id = ${sessionId} FOR UPDATE`;
            await tx`SELECT turn_id FROM session_turn_leases WHERE session_id = ${sessionId} FOR UPDATE`;
            releaseRecovery();
            const deadline = Date.now() + 5000;
            while (true) {
              const [waiter] = await tx`SELECT 1 FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`;
              if (waiter) break;
              assert.ok(Date.now() < deadline, "recovery never reached the writer");
              await delay(10);
            }
            await tx`SELECT id FROM session_turns WHERE session_id = ${sessionId} AND id = ${token.runId} FOR UPDATE NOWAIT`;
          })
          .finally(() => releaseRecovery()),
        writerReady.then(() => claimCloudTurnRecovery(token.runId)),
      ]);
      if (writer.status === "rejected") throw writer.reason;
      if (recovery.status === "rejected") throw recovery.reason;
      assert.equal(recovery.value, null);
      const listener = await listenModelRunSettings();
      const tracker = trackModelRunSettings(await currentModelRunSettings(token));
      try {
        const received = new Promise<void>((resolve) => {
          tracker.subscribe(() => resolve());
        });
        await updateSessionModel(sessionId, {
          providerId: "new-provider",
          model: "new-model",
          reasoningEffort: "high",
        });
        await Promise.race([
          received,
          delay(3000, undefined, { ref: false }).then(() => {
            throw new Error("active Turn did not receive committed settings");
          }),
        ]);
        assert.equal(tracker.snapshot().model, "new-model");
        assert.equal(tracker.snapshot().revision, 2n);
      } finally {
        tracker.close();
        await listener.unlisten();
      }
      const turn = { sessionId, turnId: token.runId, attemptEpoch: token.attemptEpoch };
      await Promise.all([
        updateSessionAuthorizationMode(sessionId, "risk-based-approval"),
        updateSessionModel(sessionId, {
          providerId: "second-provider",
          model: "second-model",
          reasoningEffort: "high",
        }),
      ]);
      assert.deepEqual(await currentModelRunSettings(token), {
        ...turn,
        revision: 4n,
        providerId: "second-provider",
        model: "second-model",
        reasoningEffort: "high",
        authorizationMode: "risk-based-approval",
      });
      assert.equal((await currentModelRunSettings(token, 1)).providerId, "provider");
      const [sessionSettings] = await getSql()`SELECT current_settings_revision FROM sessions WHERE id = ${sessionId}`;
      assert.equal(Number(sessionSettings?.current_settings_revision), 4);
      const boundary = await initialBoundary(
        sessionId,
        token.runId,
        (await session.load()).position,
        token.attemptEpoch,
      );
      await parkTurnAttempt(token, boundary);
      await releaseRunLease(token);
      const wake = await claimCloudTurnRecovery(token.runId);
      assert.equal(wake?.state, "claimed");
      if (wake?.state !== "claimed") assert.fail("missing recovery owner");
      assert.equal(wake.token.attemptEpoch, token.attemptEpoch + 1n);
      assert.equal((await currentModelRunSettings(wake.token)).revision, 4n);
      assert.equal((await currentModelRunSettings(wake.token, 1)).model, "model");
      const rows = await getSql()`SELECT id FROM session_turns WHERE session_id=${sessionId}`;
      assert.equal(rows.length, 1);
      const view = (await session.load()).view;
      assert.equal(view.deliveries.queued?.turnId, token.runId);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

for (const timing of ["after claim", "during renewal"] as const)
  test(
    "recovery cancellation closes the attempt and preserves the checkpoint, " + timing,
    { skip: !enabled, timeout: 10000 },
    async (t) => {
      const sessionId = randomUUID();
      const journal = new PostgresRuntimeSessionJournal();
      await journal.createSession({
        sessionId,
        settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
      });
      try {
        const session = await getSessionRecord(sessionId);
        const first = await claimSessionTurn(submission(session));
        assert.ok("token" in first);
        const { token } = first;
        const point = await initialBoundary(
          sessionId,
          token.runId,
          (await journal.load(sessionId)).position,
          token.attemptEpoch,
        );
        assert.equal(await parkTurnAttempt(token, point), true);
        const claimed = await claimCloudTurnRecovery(token.runId);
        assert.ok(claimed?.state === "claimed");
        if (timing === "after claim") {
          await requestAgentRunCancellation(sessionId, token.runId);
          await resumeClaimedAgentRun(claimed, createTurnHost());
        } else {
          let cancellation: ReturnType<typeof cancelRun> | undefined;
          t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
            cancellation = cancelRun(sessionId, token.runId);
            const signal = init.signal;
            assert.ok(signal, "capability renewal must use the claimed attempt signal");
            signal.throwIfAborted();
            return new Promise<Response>((_, reject) => {
              signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            });
          });
          await resumeClaimedAgentRun(claimed, createTurnHost());
          assert.equal((await cancellation)?.status, "cancelled");
        }
        const saved = await latestTurnRecoveryBoundary(sessionId, token.runId);
        assert.equal(saved.workspaceDigest, point.workspaceDigest);
        assert.equal(saved.attemptEpoch, point.attemptEpoch);
        assert.equal((await journal.load(sessionId)).view.turns[token.runId]?.outcome, "cancelled");
        assert.equal((await getSql()`SELECT 1 FROM session_turn_leases WHERE turn_id=${token.runId}`).length, 0);
        assert.equal(
          (
            await getSql()`SELECT status FROM session_turn_attempts WHERE turn_id=${token.runId} ORDER BY attempt_epoch DESC LIMIT 1`
          )[0]?.status,
          "cancelled",
        );
      } finally {
        await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
      }
    },
  );

test(
  "Stop waits for the logical Turn across interrupted attempt cleanup",
  { skip: !enabled, timeout: 10000 },
  async () => {
    const sessionId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
    });
    const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
    assert.ok("token" in claim);
    const { token } = claim;
    try {
      const routes = createAgentsRoutes({ sessions: sessionsService, runs: runsService, turnHost: createTurnHost() });
      const signal = registerRunController(token);
      const requested = once(signal, "abort");
      const response = routes.request(`/${sessionId}/agents/runs/${token.runId}/cancel`, { method: "POST" });
      await requested;
      await getSql()`UPDATE session_turn_leases SET expires_at=clock_timestamp() WHERE session_id=${sessionId}`;
      const interrupted = await claimCloudTurnRecovery(token.runId);
      assert.ok(interrupted?.state === "interrupted");
      await releaseRun(token);
      // The physical owner has exited, but the recovery worker has yet to commit turn.settled.
      await delay(200);
      await settleInterruptedTurnRecovery(interrupted);
      assert.deepEqual(await (await response).json(), { cancelled: true, status: "cancelled" });
    } finally {
      await releaseRun(token);
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

test(
  "Stop reports an unconfirmed timeout and only targets the specified Session",
  { skip: !enabled, timeout: 10000 },
  async (t) => {
    const sessionId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
    });
    try {
      const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
      assert.ok("token" in claim);
      const { token } = claim;
      assert.equal(await cancelRun(randomUUID(), token.runId), null);
      const routes = createAgentsRoutes({ sessions: sessionsService, runs: runsService, turnHost: createTurnHost() });
      const stop = () => routes.request(`/${sessionId}/agents/runs/${token.runId}/cancel`, { method: "POST" });
      const signal = registerRunController(token);
      try {
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
        const requested = once(signal, "abort");
        const response = stop();
        await requested;
        t.mock.timers.tick(30_001);
        assert.deepEqual(await (await response).json(), { cancelled: false, status: "cancelling" });
        assert.equal((await journal.load(sessionId)).view.turns[token.runId]?.status, "running");
      } finally {
        t.mock.timers.reset();
        await releaseRun(token);
      }
      assert.deepEqual(await (await stop()).json(), { cancelled: true, status: "cancelled" });
      const position = (await journal.load(sessionId)).position;
      assert.deepEqual(await (await stop()).json(), { cancelled: true, status: "cancelled" });
      assert.equal((await journal.load(sessionId)).position, position);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  },
);

test("Stop closes new Turn input admission without losing earlier receipts", { skip: !enabled }, async () => {
  const sessionId = randomUUID();
  const journal = new PostgresRuntimeSessionJournal();
  await journal.createSession({
    sessionId,
    settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
  });
  try {
    const claim = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
    assert.ok("token" in claim);
    const { token } = claim;
    const submit = (clientMessageId: string, mode: "follow-up" | "next-turn" = "follow-up", text = "more") =>
      acceptAgentRunInput({
        sessionId,
        runId: token.runId,
        principalId: "user",
        clientMessageId,
        mode,
        parts: [{ type: "text", text }],
      });
    const first = await submit("before-stop");
    assert.equal(first.state, "accepted");
    const before = await journal.load(sessionId);
    await requestAgentRunCancellation(sessionId, token.runId);
    for (const mode of ["follow-up", "next-turn"] as const) {
      await assert.rejects(submit("after-stop-" + mode, mode), {
        statusCode: 409,
        code: "agent_run_not_accepting_input",
      });
    }
    assert.deepEqual(await submit("before-stop"), first);
    await assert.rejects(submit("before-stop", "follow-up", "different"), { code: "run_input_id_conflict" });
    assert.equal((await journal.load(sessionId)).position, before.position);
    await settleSessionTurnAttempt(token, { status: "cancelled", reason: "stop" });
    assert.equal((await submit("before-stop")).state, "not_delivered");
    await assert.rejects(submit("after-settlement"), { code: "agent_run_not_accepting_input" });
    assert.equal((await journal.load(sessionId)).view.turns[token.runId]?.outcome, "cancelled");
  } finally {
    await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
  }
});

for (const state of ["running", "parked", "terminal"] as const)
  test("PostgreSQL cancellation and ownership handoff at " + state, { skip: !enabled }, async () => {
    const sessionId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId,
      settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
    });
    try {
      const session = await getSessionRecord(sessionId);
      const first = await claimSessionTurn(submission(session));
      assert.ok("token" in first);
      const { token } = first;
      const point = await initialBoundary(
        sessionId,
        token.runId,
        (await journal.load(sessionId)).position,
        token.attemptEpoch,
      );
      if (state === "terminal") {
        await settleSessionTurnAttempt(token, { status: "cancelled", reason: "done" });
        const submit = async () =>
          claimSessionTurn({ ...submission(session), expectedRevision: (await journal.load(sessionId)).position });
        await assert.rejects(submit);
        await getSql()`UPDATE session_turn_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=${sessionId}`;
        const second = await submit();
        assert.ok("token" in second);
        await releaseRunLease(token);
        const [lease] = await getSql()`SELECT turn_id FROM session_turn_leases WHERE session_id=${sessionId}`;
        assert.equal(lease?.turn_id, second.token.runId);
        return;
      }
      if (state === "parked") assert.equal(await parkTurnAttempt(token, point), true);
      await requestAgentRunCancellation(sessionId, token.runId);
      if (state === "running") {
        await assert.rejects(
          settleSessionTurnAttempt(token, { status: "failed", error: new Error("late result") }),
          /user-cancelled/,
        );
        await assert.rejects(parkTurnAttempt(token, point));
        await settleSessionTurnAttempt(token, { status: "cancelled", reason: "stop" });
      }
      const view = (await journal.load(sessionId)).view;
      assert.equal(view.turns[token.runId]?.outcome, "cancelled");
      assert.equal(await claimCloudTurnRecovery(token.runId), null);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
    }
  });

test("workspace edits cannot touch an abandoned guest or bypass its owner", { skip: !enabled }, async (t) => {
  const sessionId = randomUUID();
  const sql = getSql();
  const journal = new PostgresRuntimeSessionJournal();
  await journal.createSession({
    sessionId,
    settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
  });
  const acquire = t.mock.method(RuntimeSandboxAdapter.prototype, "acquireWorkspaceEdit", async () => {
    throw new Error("acquired an abandoned guest");
  });
  let commits = 0;
  const edit = () =>
    coordinateCloudWorkspaceUserEdit(
      { sessionId, fileId: "file", content: new Uint8Array(), expectedEtag: "etag", operationId: "edit" },
      async () => ++commits,
    );
  try {
    assert.equal(await edit(), 1);
    const first = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
    assert.ok("token" in first);
    const { token } = first;
    const scope = await sandboxExecutionLifecycle.restoring({
      session_id: sessionId,
      run_id: token.runId,
      attempt_epoch: String(token.attemptEpoch),
    });
    await sandboxExecutionLifecycle.active(scope, {
      id: "guest",
      workdir: "/workspace/work",
      expires_at: new Date(Date.now() + 60000).toISOString(),
    });
    await sql`UPDATE session_turn_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=${sessionId}`;
    await assert.rejects(edit(), { code: "workspace_busy" });
    await releaseRunLease(token);
    await assert.rejects(edit(), { code: "workspace_busy" });
    await sandboxExecutionLifecycle.releasing(scope);
    await assert.rejects(edit(), { code: "workspace_busy" });
    assert.equal(acquire.mock.callCount(), 0);
    assert.equal(commits, 1);
    await sandboxExecutionLifecycle.released(scope, { outcome: "destroyed" });
    assert.equal(await edit(), 2);
  } finally {
    await sql`DELETE FROM sessions WHERE id=${sessionId}`;
  }
});

test("workspace cleanup fences admission across host I/O and lost leases", { skip: !enabled }, async () => {
  const sessionId = randomUUID();
  const journal = new PostgresRuntimeSessionJournal();
  await journal.createSession({
    sessionId,
    settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
  });
  try {
    const first = await claimSessionTurn(submission(await getSessionRecord(sessionId)));
    assert.ok("token" in first);
    const { token } = first;
    const scope = await sandboxExecutionLifecycle.restoring({
      session_id: sessionId,
      run_id: token.runId,
      attempt_epoch: String(token.attemptEpoch),
    });
    assert.ok(!(await listPendingSessions()).some((row) => row.id === sessionId));
    await getSql()`UPDATE session_turn_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=${sessionId}`;
    await assert.rejects(
      sandboxExecutionLifecycle.active(scope, { id: "stale", expires_at: new Date().toISOString() } as Parameters<
        typeof sandboxExecutionLifecycle.active
      >[1]),
    );
    assert.equal(await claimCloudTurnRecovery(token.runId), null);
    await sandboxExecutionLifecycle.releasing(scope);
    await sandboxExecutionLifecycle.released(scope, { outcome: "destroyed" });
    assert.ok((await listPendingSessions()).some((row) => row.id === sessionId));
    assert.equal((await claimCloudTurnRecovery(token.runId))?.state, "claimed");
  } finally {
    await getSql()`DELETE FROM sessions WHERE id=${sessionId}`;
  }
});
test(
  "only one sandbox reconciler owns a sweep through the final receipt",
  { skip: !enabled, timeout: 5000 },
  async () => {
    let entered!: () => void, release!: () => void;
    const start = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const end = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const deps: SandboxExecutionReconcilerDependencies = {
      async list() {
        return [
          {
            scope: { session_id: "session", run_id: "run", attempt_epoch: "1", workspace_generation: "1" },
            state: "releasing",
            sandboxId: null,
          },
        ];
      },
      async destroy() {
        if (++calls === 1) {
          entered();
          await end;
        }
      },
      async finalize() {
        return assert.fail();
      },
      async retain() {
        assert.fail();
      },
      async releasing() {
        assert.fail();
      },
      async detach() {
        assert.fail();
      },
      async released() {},
      async failed() {
        assert.fail();
      },
    };
    const first = reconcileSandboxExecutions(deps);
    try {
      await start;
      await reconcileSandboxExecutions(deps);
      assert.equal(calls, 1);
    } finally {
      release();
      await first;
    }
    await assert.rejects(
      reconcileSandboxExecutions({
        ...deps,
        async list() {
          throw new Error("scan failed");
        },
      }),
      /scan failed/,
    );
    await reconcileSandboxExecutions(deps);
    assert.equal(calls, 2);
  },
);

test(
  "upstream mail and child receipt share the live attempt and a single transaction",
  { skip: !enabled },
  async () => {
    const journal = new PostgresRuntimeSessionJournal();
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    const [parent, child, other] = ids;
    const open = (id: string) => new StoredRuntimeSession(id, journal);
    const tree = new AgentTreeController({
      open,
      parentOf: async (id) => (id === child ? { sessionId: parent, taskId: "worker" } : null),
      openChild: async () => assert.fail(),
      readForkHistory: async () => [],
      wake: async () => assert.fail("queue-only delivery must not boot a Turn"),
      findChild: async () => null,
      cancelTurn: async () => assert.fail(),
    });
    const start = async (id: string, name: string, input: Record<string, string>) => {
      const claim = await claimSessionTurn(submission(await getSessionRecord(id)));
      assert.equal(claim.acquired, true);
      const turnId = claim.token.runId;
      await open(id)
        .forTurnAttempt(turnId, 1)
        .transition({ commitId: name, at: new Date().toISOString() }, () =>
          transition([
            { type: "model.requested", data: { modelRunId: "model", owner: { turnId }, settingsRevision: 1 } },
            { type: "model.started", data: { modelRunId: "model", attempt: 0, modelId: "model" } },
            {
              type: "call.requested",
              data: {
                callId: name,
                capability: { kind: "tool", name },
                catalogRevision: "catalog",
                executionOwner: "runtime",
                input,
                inputDigest: canonicalDigest(input),
                ordinal: 0,
                owner: { modelRunId: "model" },
              },
            },
            { type: "model.settled", data: { modelRunId: "model", outcome: "completed" } },
          ]),
        );
      return turnId;
    };
    const sql = getSql();
    try {
      for (const sessionId of [parent, other])
        await journal.createSession({
          sessionId,
          settings: {
            providerId: "provider",
            model: "model",
            reasoningEffort: "medium",
            authorizationMode: "ask-for-approval",
          },
        });
      const turn = await start(parent, "spawn_agent", { task_name: "worker", message: "work" });
      await open(parent)
        .forTurnAttempt(turn, 1)
        .transition({ at: new Date().toISOString(), commitId: "spawn" }, (view) =>
          SessionCommands.startTask(view, {
            callId: "spawn_agent",
            kind: "agent",
            name: "worker",
            taskId: "worker",
            child: { sessionId: child, name: "worker", deliveryId: "assignment" },
          }),
        );
      await openDelegatedSession({ parentSessionId: parent, childSessionId: child, taskId: "worker" });
      const childTurn = await start(child, "send_message", { target: "parent", message: "report" });
      const send = (attemptEpoch: number) =>
        tree
          .tools({ sessionId: child, turnId: childTurn, attemptEpoch })
          .send({ callId: "send_message", mode: "queue", target: "parent", message: "report", context: {} });
      const parentHead = (await open(parent).load()).position;
      const childHead = (await open(child).load()).position;
      await assert.rejects(send(2), /ownership/);
      assert.equal((await open(parent).load()).position, parentHead);
      assert.equal((await open(child).load()).position, childHead);
      const receipt = await send(1);
      const delivered = await open(parent).load();
      const sender = await open(child).load();
      assert.equal(delivered.position, parentHead + 1);
      assert.equal(sender.position, childHead + 1);
      assert.equal(sender.view.calls.send_message!.status, "settled");
      assert.deepEqual(sender.view.calls.send_message!.output, receipt);
      assert.equal(Object.values(delivered.view.deliveries).filter((item) => item.status === "admitted").length, 1);
      for (const [id, turnId] of [
        [child, childTurn],
        [parent, turn],
      ] as const) {
        await open(id).settleTurnAttempt(
          { commitId: "close", at: new Date().toISOString() },
          { turnId, attemptEpoch: 1, status: "cancelled", endedAt: new Date().toISOString() },
          (view) => cancelTurn(view, turnId, "stop"),
        );
        await releaseRunLease({ sessionId: id, runId: turnId, attemptEpoch: 1n });
      }
      await deleteSession(parent, async () => assert.fail());
      await assert.rejects(
        journal.createSession(
          {
            sessionId: child,
            settings: { providerId: "provider", model: "model", authorizationMode: "ask-for-approval" },
          },
          { sessionId: parent, taskId: "worker" },
        ),
        /no longer has a running parent/,
      );
      assert.deepEqual(
        (await sql`SELECT id FROM sessions WHERE id IN ${sql([...ids])}`).map((row) => row.id),
        [other],
      );
    } finally {
      await tree.close();
      await sql`DELETE FROM sessions WHERE id IN ${sql([...ids])}`;
    }
  },
);

test(
  "canvas reopens its committed message with the original collaborator as recovery principal",
  { skip: !enabled },
  async () => {
    const id = "cv" + randomUUID().replaceAll("-", "").slice(0, 30);
    const input = { request_id: id, provider_id: "provider", model: "model" };
    try {
      const session = await createSession(input, "canvas");
      assert.equal(session.id, id);
      const claim = await claimSessionTurn({
        ...submission(await getSessionRecord(id)),
        principal: { type: "user", id: "collaborator" },
      });
      assert.ok("token" in claim);
      await settleSessionTurnAttempt(claim.token, { status: "cancelled", reason: "test" });
      await releaseRunLease(claim.token);
      assert.equal(await canvasTurnActor(id, id, claim.token.runId), "collaborator");
      const detail = await getSession(id);
      assert.equal(detail.messages[0]?.role, "user");
      assert.match(JSON.stringify(detail.messages[0]?.content), /hello/);
      assert.equal((await createSession(input, "canvas")).id, id);
      assert.equal((await getSession(id)).messages.length, detail.messages.length);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id=${id}`;
    }
  },
);
