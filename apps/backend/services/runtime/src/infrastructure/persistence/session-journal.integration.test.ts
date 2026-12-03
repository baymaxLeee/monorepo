import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import {
  admitAndReceive,
  SessionKernel,
  StoredRuntimeSession,
  toRuntimeSessionCommit,
  transition,
} from "@repo/agent-runtime";

import { persistTurnRecoveryBoundary } from "../../application/agent/runs/physical.js";
import { closeSql, getDb, getSql } from "./index.js";
import { PostgresRuntimeSessionJournal } from "./session-journal.js";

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
    const start = toRuntimeSessionCommit(transition([{ type: "session.started", data: {} }]), {
      at: startedAt,
      commitId: "start",
    });
    const first = await journal.append(sessionId, 0, start);
    assert.equal(first.type, "committed");
    assert.equal(first.projection.position, 1);
    assert.equal(first.projection.view.session.status, "open");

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
      await journal.appendSettings(sessionId, 1, {
        providerId: "provider",
        model: "model-2",
        reasoningEffort: "high",
        authorizationMode: "risk-based-approval",
      }),
      2,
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
    const recoveryBoundary = await persistTurnRecoveryBoundary(
      { sessionId: ownedSessionId, runId: ownedTurnId, attemptEpoch: 0n },
      {
        sessionId: ownedSessionId,
        historyRevision: ownedStart.projection.position,
        historyDigest: "1".repeat(64),
        instructionDigest: "2".repeat(64),
        toolCatalogDigest: "3".repeat(64),
        workspaceDigest: "4".repeat(64),
        compactorVersion: "runtime-context-projection-v2",
        remoteBinding: null,
        snapshot: {
          schemaVersion: 1,
          execution: {
            operation: "delivery",
            reasoningEffort: "medium",
            authorizationMode: "ask-for-approval",
            pluginActivations: [],
            skills: [],
            generateTitle: false,
            activeSkillName: null,
            instructions: null,
            providerBinding: { id: "provider", model: "model", supportsImageInput: false },
          },
        },
      },
    );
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
    await owned
      .forTurnAttempt(ownedTurnId, 0)
      .transition({ at: new Date().toISOString(), commitId: "owned-turn:current-writer" }, (view) =>
        SessionKernel.admitTurnInput(view, {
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
          SessionKernel.admitTurnInput(view, {
            turnId: ownedTurnId,
            deliveryId: "expired-follow-up",
            mode: "follow-up",
            parts: [{ kind: "text", text: "expired" }],
            principal: { id: "user", type: "user" },
          }),
        ),
      /lost physical Turn ownership/,
    );
    await owned.settleTurnAttempt(
      { at: "2026-12-02T00:00:03.000Z", commitId: "owned-turn:settle" },
      {
        attemptEpoch: 0,
        endedAt: "2026-12-02T00:00:03.000Z",
        status: "cancelled",
        turnId: ownedTurnId,
      },
      (view) => SessionKernel.cancelTurn(view, ownedTurnId, "test-complete"),
    );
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
  } finally {
    await getSql()`DELETE FROM sessions WHERE id = ${sessionId}`;
  }
});
