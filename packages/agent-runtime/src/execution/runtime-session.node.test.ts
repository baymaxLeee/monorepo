import assert from "node:assert/strict";
import { test } from "node:test";

import { fact, transition } from "../harness/session-machine/commit.js";
import { emptySessionView, foldLine } from "../protocol/session-projection/index.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type CreateRuntimeSessionInput,
  type RuntimeSessionCommit,
  type RuntimeContextCheckpointRecord,
  type RuntimeSessionJournal,
  type RuntimeSessionProjection,
  type RuntimeSessionSettings,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
} from "./journal.js";
import { RuntimeInteractionResponseStaleError, RuntimeSession, StoredRuntimeSession } from "./runtime-session.js";

class ConflictingJournal implements RuntimeSessionJournal<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();
  private conflict = true;

  async load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return { sessionId, position: this.view.position, view: structuredClone(this.view) };
  }

  async append(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    const duplicate = this.commits.get(commit.commitId);
    if (duplicate !== undefined) {
      if (duplicate !== commit.digest) throw new Error("commit identity conflict");
      return { type: "already-committed", projection: await this.load(sessionId) };
    }
    if (this.conflict) {
      this.conflict = false;
      foldLine(this.view, { at: commit.line.at, facts: [fact("session.started", {})] }, this.view.position);
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, this.view.position);
    }
    if (expectedPosition !== this.view.position) {
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, this.view.position);
    }
    this.commits.set(commit.commitId, commit.digest);
    foldLine(this.view, commit.line, this.view.position);
    return { type: "committed", projection: await this.load(sessionId) };
  }
}

test("RuntimeSession reloads and recomputes a transition after a position conflict", async () => {
  const session = new RuntimeSession("session-1", new ConflictingJournal());
  const result = await session.transition({ commitId: "turn-1", at: "2026-12-02T00:00:00.000Z" }, (view) =>
    transition([
      ...(view.session.status === "new" ? [fact("session.started", {})] : []),
      fact("turn.started", {
        cause: { policy: "test" },
        follows: view.session.latestTurnId ?? null,
        turnId: "turn-1",
      }),
    ]),
  );

  assert.equal(result.type, "committed");
  assert.equal(result.projection.position, 2);
  assert.equal(result.projection.view.turns["turn-1"]?.status, "running");
});

class MemoryStore implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  readonly attempts: RuntimeTurnAttemptRecord[] = [];
  readonly checkpoints: RuntimeContextCheckpointRecord[] = [];
  readonly commits: RuntimeSessionCommit[] = [];

  load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return Promise.resolve({ sessionId, position: this.view.position, view: structuredClone(this.view) });
  }

  async append(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    if (expectedPosition !== this.view.position) {
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, this.view.position);
    }
    this.commits.push(commit);
    foldLine(this.view, commit.line, this.view.position);
    return { type: "committed", projection: await this.load(sessionId) };
  }

  async appendWithTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    attempt: RuntimeTurnAttemptRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    const result = await this.append(sessionId, expectedPosition, commit);
    this.attempts.push(attempt);
    return result;
  }

  appendForTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  appendAfterTurnAttemptInterruption(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  appendWithTurnAttemptSettlement(
    _sessionId: string,
    _expectedPosition: number,
    _commit: RuntimeSessionCommit,
    _settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<SessionView>> {
    throw new Error("not used");
  }

  async appendWithContextCheckpoint(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    checkpoint: RuntimeContextCheckpointRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    const result = await this.append(sessionId, expectedPosition, commit);
    this.checkpoints.push(checkpoint);
    return result;
  }

  createSession(_input: CreateRuntimeSessionInput): void {}
  appendSettings(_sessionId: string, expectedRevision: number, _settings: RuntimeSessionSettings): number {
    return expectedRevision + 1;
  }
}

test("RuntimeSession cascades terminal ownership before the host sees the commit", async () => {
  const store = new MemoryStore();
  const session = new RuntimeSession("session", store);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "open" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("interaction.opened", {
        interactionId: "question",
        request: { kind: "question", prompt: "Continue?" },
        subject: { turnId: "turn" },
        subjectRevision: 1,
      }),
    ]),
  );

  await session.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "cancel" }, () =>
    transition([fact("turn.settled", { outcome: "cancelled", turnId: "turn" })]),
  );

  assert.deepEqual(
    store.commits.at(-1)?.line.facts.map((entry) => entry.type),
    ["interaction.settled", "turn.settled"],
  );
  assert.equal(
    (store.commits.at(-1)?.line.facts[0]?.data as { readonly outcome?: string } | undefined)?.outcome,
    "interrupted",
  );
});

test("RuntimeSession rejects an invalid semantic line before invoking the host journal", async () => {
  const store = new MemoryStore();
  const session = new RuntimeSession("session", store);

  await assert.rejects(
    session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "invalid" }, () =>
      transition([
        fact("turn.started", {
          cause: { policy: "test" },
          follows: null,
          turnId: "turn",
        }),
      ]),
    ),
    /introduce-before-reference/,
  );
  assert.equal(store.commits.length, 0);
});

test("Context checkpoint settles an existing ContextChange in the same store commit", async () => {
  const store = new MemoryStore();
  const session = new StoredRuntimeSession("session", store);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "context:start" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("context.started", {
        changeId: "context",
        kind: "compaction",
        trigger: { inputTokens: 42_000 },
        turnId: "turn",
      }),
    ]),
  );
  const checkpoint: RuntimeContextCheckpointRecord = {
    changeId: "context",
    coveredTurnId: "turn",
    turnAttemptEpoch: 3,
    triggerInputTokens: 42_000,
    checkpoint: {
      expectedRevision: null,
      coveredThroughMessageId: "message-1",
      estimatedTokens: 1_024,
      state: { version: "runtime-context-v1", summary: "durable summary" },
    },
    binding: {
      sourceHistoryRevision: 7,
      sourceHistoryDigest: "history",
      instructionDigest: "instructions",
      toolCatalogDigest: "catalog",
      workspaceDigest: "workspace",
      compactorVersion: "runtime-context-v1",
    },
  };

  await session.commitContextCheckpoint({ at: "2026-12-02T00:00:01.000Z", commitId: "context:completed" }, checkpoint);

  assert.deepEqual(
    store.commits.at(-1)?.line.facts.map((entry) => entry.type),
    ["context.settled"],
  );
  assert.deepEqual(store.checkpoints, [checkpoint]);
  const projection = await session.load();
  assert.equal(projection.view.contextChanges.context?.status, "settled");
  assert.equal(projection.view.contextChanges.context?.outcome, "completed");
});

test("Interaction settlement and replacement physical owner commit together without creating another Turn", async () => {
  const store = new MemoryStore();
  const session = new StoredRuntimeSession("session", store);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "waiting" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("interaction.opened", {
        interactionId: "approval",
        request: {
          kind: "question",
          prompt: "Allow?",
          options: [
            { id: "accept", label: "Allow" },
            { id: "decline", label: "Deny" },
          ],
        },
        subject: { turnId: "turn" },
        subjectRevision: 1,
      }),
    ]),
  );
  const attempt: RuntimeTurnAttemptRecord = {
    turnId: "turn",
    attemptEpoch: 2,
    operation: "interaction-response",
    ownerToken: "owner-2",
    historyRevision: 1,
    settingsRevision: 1,
    nextSettingsRevision: 1,
    workspaceGeneration: "workspace-2",
    status: "running",
    startedAt: "2026-12-02T00:00:01.000Z",
  };
  await session.respondToInteractionWithTurnAttempt(
    {
      idempotencyKey: "response-1",
      interactionId: "approval",
      subjectRevision: 1,
      value: { optionId: "accept" },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    attempt,
  );

  const projection = await session.load();
  assert.equal(projection.view.interactions.approval?.outcome, "accepted");
  assert.equal(Object.keys(projection.view.turns).length, 1);
  assert.deepEqual(store.attempts, [attempt]);

  await assert.rejects(
    session.respondToInteractionWithTurnAttempt(
      {
        idempotencyKey: "response-2",
        interactionId: "approval",
        subjectRevision: 1,
        value: { optionId: "accept" },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "test" } },
      { ...attempt, attemptEpoch: 3, ownerToken: "owner-3" },
    ),
    RuntimeInteractionResponseStaleError,
  );
  assert.equal(store.attempts.length, 1);
});
