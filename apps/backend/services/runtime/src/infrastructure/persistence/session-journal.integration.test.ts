import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  RUNTIME_SESSION_COMMIT_RESCAN_MS,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  admitAndReceive,
  cancelTurn,
  SessionCommands,
  StoredRuntimeSession,
  toRuntimeSessionCommit,
  transition,
} from "@repo/agent-runtime";

import {
  bootCloudTurn,
  claimCloudTurnRecovery,
  currentModelRunSettings,
  latestTurnRecoveryBoundary,
  listQueuedSessions,
  parkTurnAttempt,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  releaseRunLease,
} from "../../application/agent/runs/physical.js";
import { trackModelRunSettings } from "../../application/model-run-settings.js";
import {
  getSessionTitles,
  submitSessionInteractionResponse,
  updateSessionAuthorizationMode,
  updateSessionModel,
} from "../../application/session-runtime.js";
import { closeSql, getDb, getSql } from "./index.js";
import { PostgresRuntimeSessionJournal } from "./session-journal.js";
import { listenModelRunSettings } from "./settings-listener.js";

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
    const [delivery] = await getSql()<Array<{ unchanged: boolean }>>`
      SELECT d.xmin = c.xmin AS unchanged FROM session_deliveries d
      JOIN session_commits c ON c.session_id = d.session_id AND c.position = 0
      WHERE d.session_id = ${sessionId} AND d.id = 'mail'
    `;
    assert.equal(delivery?.unchanged, true, "an unrelated Turn must not rewrite an older delivery");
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
    const [persistedContent] = await getSql()<{ value_json: string }[]>`SELECT value_json::text AS value_json
      FROM session_content_parts
      WHERE session_id = ${sessionId} AND id = 'answer'`;
    assert.equal(persistedContent?.value_json, '"OK"');

    assert.equal(
      await journal.appendSettings(sessionId, {
        providerId: "provider",
        model: "model-2",
        reasoningEffort: "high",
        authorizationMode: "risk-based-approval",
      }),
      true,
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
        nextSettingsRevision: 1,
        operation: "delivery",
        ownerToken: "owned-token",
        settingsRevision: 1,
        startedAt: ownedStartedAt,
        status: "running",
        turnId: ownedTurnId,
        workspaceGeneration: "0",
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
      { ...recoveryBoundary, stepIndex: 0, modelRunId: resumedModel, historyRevision: (await owned.load()).position },
    );
    assert.equal(nextBoundary.settingsRevision, 2n);
    assert.equal(nextBoundary.snapshot.execution.reasoningEffort, "high");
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
        schemaVersion: 1,
        execution: {
          operation: "delivery",
          reasoningEffort: "medium",
          authorizationMode: "ask-for-approval",
          pluginActivations: [],
          contextSourceDigest: "context",
          skills: [],
          activeSkillName: null,
          instructions: null,
          providerBinding: { id: "provider", model: "model", supportsImageInput: false },
        },
      },
    },
  );
}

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
      await session.transition({ at: new Date().toISOString(), commitId: "initial" }, (view) =>
        admitAndReceive(view, {
          turnId: "turn",
          delivery: { deliveryId: "initial", parts: [{ kind: "text", text: "first" }] },
        }),
      );
      assert.equal((await reader.next()).value?.facts[0]?.type, "session.started");
      const pending = reader.next();
      await session.transition({ at: new Date().toISOString(), commitId: "input" }, (view) =>
        SessionCommands.admitTurnInput(view, {
          turnId: "turn",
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
            ${JSON.stringify(commit.line)}::jsonb, ${commit.line.at})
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
          nextSettingsRevision: 1,
          operation: "delivery",
          ownerToken: randomUUID(),
          settingsRevision: 1,
          startedAt: at,
          status: "running",
          turnId,
          workspaceGeneration: "workspace-1",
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

test("PostgreSQL replays only the physical owner admitted by this response", { skip: !enabled }, async () => {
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
        nextSettingsRevision: 1,
        operation: "delivery",
        ownerToken: randomUUID(),
        settingsRevision: 1,
        startedAt: at,
        status: "running",
        workspaceGeneration: "0",
      },
      (view) =>
        admitAndReceive(view, {
          delivery: { deliveryId: "request", principal: { type: "user", id: "user" }, parts: [] },
          turnId,
        }),
    );
    const entry = await initialBoundary(sessionId, turnId, (await session.load()).position);
    await persistAgentRunPluginSnapshot(
      { sessionId, runId: turnId, attemptEpoch: 0n },
      {
        schemaVersion: 1,
        snapshotId: "frozen-plugin-resolution",
        snapshotDigest: `sha256:${"a".repeat(64)}`,
        plugins: [],
        connectionGrants: [],
      },
    );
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
    assert.equal(refused.token, null);
    const answered = await submitSessionInteractionResponse(sessionId, live, requester);
    assert.equal(answered.token, null);
    assert.equal((await session.load()).view.interactions[live.interactionId]?.status, "settled");
    const first = await question(0);
    const postWrite = { ...entry, workspaceDigest: "5".repeat(64), historyRevision: (await session.load()).position };
    await parkTurnAttempt({ sessionId, runId: turnId, attemptEpoch: 0n }, postWrite);
    const resumed = await submitSessionInteractionResponse(sessionId, first, requester);
    assert.equal(resumed.token?.attemptEpoch, 1n);
    if (!resumed.token) assert.fail("missing resumed Turn owner");
    assert.equal((await readAgentRunPluginSnapshot(resumed.token))?.snapshotId, "frozen-plugin-resolution");
    const inherited = await latestTurnRecoveryBoundary(sessionId, turnId);
    assert.equal(inherited.workspaceDigest, postWrite.workspaceDigest);
    assert.equal(inherited.historyRevision, postWrite.historyRevision);
    assert.equal(inherited.settingsRevision, entry.settingsRevision);
    assert.equal(inherited.snapshot.execution.operation, "interaction-response");
    await releaseRunLease({ sessionId, runId: turnId, attemptEpoch: 0n });
    const leases = await getSql()`SELECT attempt_epoch FROM session_turn_leases WHERE session_id = ${sessionId}`;
    assert.equal(Number(leases[0]?.attempt_epoch), 1);
    const replay = await submitSessionInteractionResponse(sessionId, first, requester);
    assert.equal(replay.admitted, false);
    assert.equal(replay.token?.attemptEpoch, 1n);
    const second = await question(1);
    await parkTurnAttempt(
      { sessionId, runId: turnId, attemptEpoch: 1n },
      { ...inherited, historyRevision: (await session.load()).position },
    );
    assert.equal((await submitSessionInteractionResponse(sessionId, second, requester)).token?.attemptEpoch, 2n);
    assert.equal((await submitSessionInteractionResponse(sessionId, first, requester)).token, null);
    assert.equal((await session.load()).view.interactions[first.interactionId]?.outcome, "accepted");
  } finally {
    await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
  }
});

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
        (await listQueuedSessions()).some(({ id }) => id === sessionId),
        false,
      );
      assert.equal(await bootCloudTurn(sessionId), null);
      await session.transition({ at: new Date().toISOString(), commitId: "inbox" }, () =>
        transition([
          { type: "delivery.admitted", data: { deliveryId: "queued", parts: [{ kind: "text", text: "test" }] } },
        ]),
      );
      assert.ok((await listQueuedSessions()).some(({ id }) => id === sessionId));
      const contenders = await Promise.all(Array.from({ length: 16 }, () => bootCloudTurn(sessionId)));
      const claims = contenders.filter((c) => c !== null);
      assert.equal(claims.length, 1);
      const token = claims[0]!.token;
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
