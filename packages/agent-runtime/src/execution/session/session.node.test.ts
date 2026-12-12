import assert from "node:assert/strict";
import { test } from "node:test";

import type { UIMessageChunk } from "ai";

import { callRequested } from "../../harness/call-facts.js";
import { resolveInteractionResponse } from "../../harness/hitl/delivery.js";
import type { InteractionResponseCommand } from "../../harness/hitl/responses.js";
import { historyPrefixDigest, sessionModelHistory } from "../../harness/messages.js";
import { fact, transition } from "../../harness/session-machine/commit.js";
import { HostTransitions } from "../../harness/session-machine/host-transitions.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type CreateRuntimeSessionInput,
  type RuntimeSessionCommit,
  type RuntimeContextCheckpointRecord,
  type RuntimeSessionJournal,
  type RuntimeSessionRead,
  type RuntimeSessionSettings,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
} from "../../hosts/fenced/storage.js";
import { committedSessionChunks } from "../../hosts/runtime/ui-message-stream.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { openSessionCommitPublisher } from "../session-events/session-publisher.js";
import { importedSessionHistory, importSessionFork } from "./pending-history.js";
import { RuntimeInteractionResponseStaleError, RuntimeSession, StoredRuntimeSession } from "./session.js";

class ConflictingJournal implements RuntimeSessionJournal<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();
  private conflict = true;

  async load(sessionId: string): Promise<RuntimeSessionRead<SessionView>> {
    return { sessionId, currentSettingsRevision: 1, position: this.view.position, view: structuredClone(this.view) };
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
  private readonly committed = new EventTarget();
  readonly attempts: RuntimeTurnAttemptRecord[] = [];
  readonly checkpoints: RuntimeContextCheckpointRecord[] = [];
  readonly commits: RuntimeSessionCommit[] = [];
  dropNextNotification = false;

  async *subscribe(_sessionId: string, fromPosition: number, signal?: AbortSignal) {
    let position = fromPosition;
    let notify: (() => void) | undefined;
    const wake = () => notify?.();
    this.committed.addEventListener("commit", wake);
    signal?.addEventListener("abort", wake);
    try {
      while (!signal?.aborted) {
        const changed = new Promise<void>((resolve) => {
          notify = resolve;
        });
        for (const commit of this.commits.slice(position)) {
          if (signal?.aborted) return;
          position++;
          yield commit.line;
        }
        if (!signal?.aborted)
          await Promise.race([
            changed,
            new Promise<void>((resolve) => {
              setTimeout(resolve, 10);
            }),
          ]);
      }
    } finally {
      this.committed.removeEventListener("commit", wake);
      signal?.removeEventListener("abort", wake);
    }
  }

  load(sessionId: string): Promise<RuntimeSessionRead<SessionView>> {
    return Promise.resolve({
      sessionId,
      currentSettingsRevision: 1,
      position: this.view.position,
      view: structuredClone(this.view),
    });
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
    if (this.dropNextNotification) this.dropNextNotification = false;
    else this.committed.dispatchEvent(new Event("commit"));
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

test("the durable commit publisher folds rapid lines against each line's own post-commit view", async () => {
  const store = new MemoryStore();
  const follower = new StoredRuntimeSession("session-lines", store);
  const writer = new StoredRuntimeSession("session-lines", store);
  const deliveryStates: string[] = [];
  const publisher = openSessionCommitPublisher({
    session: follower,
    initial: await follower.load(),
    deliver: (_line, view) => {
      const status = view.deliveries.delivery?.status;
      if (status) deliveryStates.push(status);
    },
  });

  await writer.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "admitted" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", {
        deliveryId: "delivery",
        principal: { type: "user", id: "user" },
        parts: [{ kind: "text", text: "hello" }],
      }),
    ]),
  );
  const consumed = await writer.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "consumed" }, () =>
    transition([
      fact("turn.started", { cause: { deliveryId: "delivery" }, follows: null, turnId: "turn" }),
      fact("delivery.consumed", {
        deliveryId: "delivery",
        parts: [{ kind: "text", text: "hello" }],
        turnId: "turn",
      }),
    ]),
  );
  assert.ok("projection" in consumed);
  await publisher.publishedThrough(consumed.projection.position);
  await publisher[Symbol.asyncDispose]();

  assert.deepEqual(deliveryStates, ["admitted", "consumed"]);
});

test("the durable commit publisher preserves untouched projection tables by reference", async () => {
  const store = new MemoryStore();
  const follower = new StoredRuntimeSession("session-structural-sharing", store);
  const writer = new StoredRuntimeSession("session-structural-sharing", store);
  const initial = await follower.load();
  let delivered: SessionView | undefined;
  const publisher = openSessionCommitPublisher({
    session: follower,
    initial,
    deliver: (_line, view) => {
      delivered = view;
    },
  });

  const committed = await writer.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "structural-sharing" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", {
        deliveryId: "delivery",
        principal: { type: "user", id: "user" },
        parts: [{ kind: "text", text: "hello" }],
      }),
    ]),
  );
  assert.ok("projection" in committed);
  await publisher.publishedThrough(committed.projection.position);
  await publisher[Symbol.asyncDispose]();

  assert.ok(delivered);
  assert.notEqual(delivered.deliveries, initial.view.deliveries);
  assert.equal(delivered.calls, initial.view.calls);
  assert.equal(delivered.turns, initial.view.turns);
  assert.equal(delivered.interactions, initial.view.interactions);
  assert.equal(delivered.effects, initial.view.effects);
});

test("the durable commit publisher stops when its physical attempt loses ownership", async () => {
  const store = new MemoryStore();
  const follower = new StoredRuntimeSession("session-fenced-publisher", store);
  const writer = new StoredRuntimeSession("session-fenced-publisher", store);
  const ownership = new AbortController();
  const delivered: string[] = [];
  const publisher = openSessionCommitPublisher({
    session: follower,
    initial: await follower.load(),
    signal: ownership.signal,
    deliver: (line) => {
      delivered.push(line.facts[0]?.type ?? "empty");
    },
  });

  ownership.abort(new Error("physical attempt ownership lost"));
  await writer.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "replacement-attempt" }, () =>
    transition([fact("session.started", {})]),
  );
  await publisher[Symbol.asyncDispose]();

  assert.deepEqual(delivered, []);
});

test("the durable commit publisher releases its barrier only after ordered delivery completes", async () => {
  const store = new MemoryStore();
  const follower = new StoredRuntimeSession("session-delivery-barrier", store);
  const writer = new StoredRuntimeSession("session-delivery-barrier", store);
  let acceptDelivery!: () => void;
  const deliveryAccepted = new Promise<void>((resolve) => {
    acceptDelivery = resolve;
  });
  let deliveryStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    deliveryStarted = resolve;
  });
  const publisher = openSessionCommitPublisher({
    session: follower,
    initial: await follower.load(),
    deliver: async () => {
      deliveryStarted();
      await deliveryAccepted;
    },
  });

  const committed = await writer.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "delivery-barrier" }, () =>
    transition([fact("session.started", {})]),
  );
  assert.ok("projection" in committed);
  await started;
  let released = false;
  const barrier = publisher.publishedThrough(committed.projection.position).then(() => {
    released = true;
  });
  await Promise.resolve();
  assert.equal(released, false);

  acceptDelivery();
  await barrier;
  assert.equal(released, true);
  await publisher[Symbol.asyncDispose]();
});

test("accepted request_permissions executes its grant after approval in the response commit", async () => {
  const store = new MemoryStore();
  const writer = new StoredRuntimeSession("session", store);
  const input = {
    permissions: { file_system: { write: ["/workspace/output.txt"] } },
    reason: "Write the requested output.",
  };
  const authority = input.permissions;
  await writer.transition({ commitId: "permission-request", at: "2026-12-02T00:00:00.000Z" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { turnId: "turn", follows: null, cause: { deliveryId: "requester" } }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
      callRequested({
        callId: "permissions",
        owner: { turnId: "turn" },
        capability: { kind: "tool", name: "request_permissions" },
        input,
        catalogRevision: "catalog",
        executionOwner: "runtime",
        ordinal: 0,
      }),
      fact("interaction.opened", {
        interactionId: "permission-approval",
        permissionBinding: {
          authority,
          authorityDigest: canonicalDigest(authority),
          policyRevision: "policy",
        },
        request: {
          kind: "permission-grant",
          prompt: input.reason,
          display: "confirmation",
          options: [
            { id: "accept", label: "Allow", style: "primary" },
            { id: "decline", label: "Deny", style: "default" },
          ],
        },
        subject: { callId: "permissions" },
        subjectRevision: 1,
      }),
    ]),
  );

  // A response is always handled by a fresh physical host/session instance;
  // no planning-time JavaScript state is available here.
  const resumed = new StoredRuntimeSession("session", store);
  const commitCount = store.commits.length;
  await resumed.respondToInteraction(
    {
      idempotencyKey: "permission-click",
      interactionId: "permission-approval",
      subjectRevision: 1,
      value: { optionId: "accept", data: { scope: "session" } },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    "2026-12-02T00:00:01.000Z",
  );

  const view = (await resumed.load()).view;
  const grants = Object.values(view.permissionGrants);
  assert.equal(store.commits.length, commitCount + 1);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.sourceCallId, "permissions");
  assert.deepEqual(grants[0]?.authority, authority);
  assert.equal(view.calls.permissions?.outcome, "completed");
  assert.deepEqual(view.calls.permissions?.modelOutput, {
    type: "json",
    value: { scope: "session", permissions: authority },
  });
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(Object.keys(view.effects).length, 0);

  const replay = await resumed.respondToInteraction(
    {
      idempotencyKey: "permission-click",
      interactionId: "permission-approval",
      subjectRevision: 1,
      value: { optionId: "accept", data: { scope: "session" } },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    "2026-12-02T00:00:02.000Z",
  );
  assert.equal(replay.type, "replayed");
  assert.equal(replay.wake, false);
  assert.equal(replay.response.responseId, Object.values(view.responses)[0].responseId);
  assert.equal(store.commits.length, commitCount + 1);
});

test("client result admission settles its claimed Effect, Attempt and Call in one commit", async () => {
  const action = { steps: [{ ref: "picker", action: "setValue", args: ["A"] }] };
  const receipt = {
    ok: true,
    steps: [{ step: 0, ref: "picker", warning: "Ambiguous label" }],
    appeared: [],
    values: {},
  };
  for (const { name, input, data, failed } of [
    { name: "snapshot", input: {}, data: [], failed: false },
    { name: "snapshot", input: {}, data: [], failed: true },
    { name: "act", input: action, data: receipt, failed: false },
  ]) {
    const store = new MemoryStore();
    const session = new StoredRuntimeSession("session", store);
    await session.transition({ commitId: "open", at: "2026-12-02T00:00:00.000Z" }, () =>
      transition([
        fact("session.started", {}),
        fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
        fact("turn.started", { turnId: "turn", follows: null, cause: { deliveryId: "requester" } }),
        fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
        callRequested({
          callId: "client",
          owner: { turnId: "turn" },
          capability: { kind: "tool", name },
          input,
          catalogRevision: "catalog",
          executionOwner: "client",
          ordinal: 0,
        }),
      ]),
    );
    const execution = new HostTransitions(
      session.forTurnAttempt("turn", 1),
      "turn",
      1,
      "catalog",
      "policy",
      "browser",
      "workspace",
      "ask-for-approval",
      {
        id: "test",
        location: "local",
        workspace: {
          root: "/workspace",
          access: "read-write",
          isolation: "direct",
          persistence: "host",
          externalSources: "unavailable",
        },
        network: { access: "disabled", protocols: [] },
        process: { shell: true, lifetime: "session", backgroundServices: "session-scoped" },
        deliverables: "workspace-reference",
        permissions: { profileId: "browser", enforcement: "managed", authorizationMode: "ask-for-approval" },
      },
    );
    const plan = {
      callId: "client",
      authority: {},
      action: {},
      operationId: "client",
      policy: "policy",
      effectClass: name === "act" ? ("write" as const) : ("read" as const),
    };
    const beforeAdmission = store.commits.length;
    await execution.admitClientExecution({ ...plan, effectInput: input });
    assert.equal(store.commits.length, beforeAdmission + 1);
    const before = (await session.load()).view;
    const interaction = Object.values(before.interactions)[0];
    const attempt = Object.values(before.attempts)[0];
    const effect = Object.values(before.effects)[0];
    const response: InteractionResponseCommand = {
      interactionId: interaction.interactionId,
      subjectRevision: interaction.subjectRevision,
      idempotencyKey: "result",
      value: {
        data: failed
          ? { ok: false, status: "failed", error: { message: "page closed" } }
          : { ok: true, status: "completed", data },
      },
    };
    const delivery = { principal: { type: "user" as const, id: "user" }, source: { channel: "test" } };
    const count = store.commits.length;
    await assert.rejects(
      session.respondToInteraction(
        {
          ...response,
          value: {
            data: {
              ok: true,
              status: "completed",
              data: name === "act" ? { ...receipt, steps: [{ ...receipt.steps[0], warning: 42 }] } : "invalid snapshot",
            },
          },
        },
        delivery,
      ),
      /客户端工具响应无效/,
    );
    assert.equal(store.commits.length, count);
    assert.equal(store.attempts.length, 0);
    assert.throws(
      () =>
        resolveInteractionResponse(
          { ...before, effects: { [effect.effectId]: { ...effect, status: "settled", outcome: "unknown" } } },
          { ...response, responseId: "response", deliveryId: "delivery" },
        ),
      /does not own the claimed execution/,
    );
    await session.respondToInteraction(response, delivery);
    const after = (await session.load()).view;
    assert.equal(store.commits.length, count + 1);
    await assert.rejects(
      session.respondToInteraction(
        {
          ...response,
          value: {
            data: { ok: true, status: "completed", data: [{ ref: "other", component: "button", actions: [] }] },
          },
        },
        delivery,
      ),
      /idempotency key was reused/,
    );
    assert.equal(after.interactions[interaction.interactionId]?.status, "settled");
    assert.equal(after.effects[effect.effectId]?.outcome, failed ? "failed" : "completed");
    assert.equal(after.attempts[attempt.attemptId]?.outcome, failed ? "failed" : "completed");
    assert.equal(after.calls.client?.outcome, failed ? "failed" : "completed");
    assert.deepEqual(
      after.calls.client?.modelOutput,
      failed ? { type: "error-text", value: "page closed" } : { type: "json", value: data },
    );
    assert.equal((await session.respondToInteraction(response, delivery)).type, "replayed");
    assert.equal(store.commits.length, count + 1);
    await assert.rejects(
      session.respondToInteraction({ ...response, idempotencyKey: "late" }, delivery),
      RuntimeInteractionResponseStaleError,
    );
    assert.equal(store.attempts.length, 0);
  }
});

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
      fact("delivery.admitted", { deliveryId: "message-1", principal: { type: "user", id: "user" } }),
      fact("delivery.consumed", {
        deliveryId: "message-1",
        turnId: "turn",
        parts: [{ kind: "text", text: "original" }],
      }),
      fact("context.started", {
        changeId: "context",
        kind: "compaction",
        trigger: { inputTokens: 42_000 },
        turnId: "turn",
      }),
    ]),
  );
  const { view: source } = await session.load();
  const cursor = "delivery:message-1";
  const checkpoint: RuntimeContextCheckpointRecord = {
    changeId: "context",
    turnId: "turn",
    coveredTurnId: "turn",
    turnAttemptEpoch: 3,
    triggerInputTokens: 42_000,
    checkpoint: {
      expectedRevision: null,
      coveredThroughMessageId: cursor,
      estimatedTokens: 1_024,
      state: { version: "runtime-context-v1", summary: "durable summary" },
    },
    binding: {
      sourceHistoryRevision: source.position,
      sourceHistoryDigest: historyPrefixDigest(sessionModelHistory(source), cursor)!,
      instructionDigest: "instructions",
      toolCatalogDigest: "catalog",
      workspaceDigest: "workspace",
      compactorVersion: "runtime-context-v1",
    },
  };

  await assert.rejects(
    session.commitContextCheckpoint(
      { at: "2026-12-02T00:00:01.000Z", commitId: "stale" },
      {
        ...checkpoint,
        binding: { ...checkpoint.binding, sourceHistoryDigest: "different selected prefix" },
      },
    ),
    /history changed/,
  );
  assert.equal(store.checkpoints.length, 0);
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

test("Interaction settlement never manufactures a physical owner or another Turn", async () => {
  const store = new MemoryStore();
  const session = new StoredRuntimeSession("session", store);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "waiting" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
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
  await session.respondToInteraction(
    {
      idempotencyKey: "response-1",
      interactionId: "approval",
      subjectRevision: 1,
      value: { optionId: "accept" },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
  );

  const projection = await session.load();
  assert.equal(projection.view.interactions.approval?.outcome, "accepted");
  assert.equal(Object.keys(projection.view.turns).length, 1);
  assert.deepEqual(store.attempts, []);

  await assert.rejects(
    session.respondToInteraction(
      {
        idempotencyKey: "response-2",
        interactionId: "approval",
        subjectRevision: 1,
        value: { optionId: "accept" },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    ),
    RuntimeInteractionResponseStaleError,
  );
  assert.equal(store.attempts.length, 0);
});

test("ask_user accepts only raw complete answers and owns the CallResult in response admission", async () => {
  const store = new MemoryStore();
  const session = new StoredRuntimeSession("session", store);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "waiting-question" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
      callRequested({
        callId: "ask",
        capability: { kind: "tool", name: "ask_user" },
        catalogRevision: "catalog",
        executionOwner: "client",
        input: {
          questions: [
            {
              id: "scope",
              header: "Scope",
              question: "Which scope should I use?",
              options: [{ label: "Shared", description: "Use the shared Runtime scope." }],
            },
          ],
        },
        ordinal: 0,
        owner: { modelRunId: "model" },
      }),
      fact("interaction.opened", {
        interactionId: "question",
        request: { kind: "question", prompt: "Answer the requested questions." },
        subject: { callId: "ask" },
        subjectRevision: 1,
      }),
      callRequested({
        callId: "ask-second",
        capability: { kind: "tool", name: "ask_user" },
        catalogRevision: "catalog",
        executionOwner: "client",
        input: {
          questions: [
            {
              id: "format",
              header: "Format",
              question: "Which format should I use?",
              options: [{ label: "JSON", description: "Return JSON." }],
            },
          ],
        },
        ordinal: 1,
        owner: { modelRunId: "model" },
      }),
      fact("interaction.opened", {
        interactionId: "question-second",
        request: { kind: "question", prompt: "Answer the second requested question." },
        subject: { callId: "ask-second" },
        subjectRevision: 1,
      }),
      fact("model.settled", { modelRunId: "model", outcome: "completed" }),
    ]),
  );

  const questionView = (await session.load()).view;
  const clientExecutionView: SessionView = {
    ...questionView,
    calls: {
      ...questionView.calls,
      ask: {
        ...questionView.calls.ask,
        capability: { ...questionView.calls.ask.capability, name: "snapshot" },
      },
    },
  };
  assert.throws(
    () =>
      resolveInteractionResponse(clientExecutionView, {
        deliveryId: "delivery-client",
        idempotencyKey: "client-result",
        interactionId: "question",
        responseId: "response-client",
        subjectRevision: 1,
        value: { data: [] },
      }),
    /question Interaction can settle only the shared ask_user Call/,
  );
  await assert.rejects(
    session.respondToInteraction(
      {
        idempotencyKey: "wrapped",
        interactionId: "question",
        subjectRevision: 1,
        value: {
          data: {
            ok: true,
            status: "completed",
            data: { answers: { scope: { answers: ["Shared"] } } },
          },
        },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    ),
    /ask_user response is invalid/,
  );
  assert.equal(store.attempts.length, 0);

  await assert.rejects(
    session.respondToInteraction(
      {
        idempotencyKey: "incomplete",
        interactionId: "question",
        subjectRevision: 1,
        value: { data: { answers: {} } },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    ),
    /answer every requested question/,
  );
  assert.equal(store.attempts.length, 0);

  const activeStreamSession = new StoredRuntimeSession("session", store);
  const responseSession = new StoredRuntimeSession("session", store);
  const streamed: UIMessageChunk[] = [];
  const publisher = openSessionCommitPublisher({
    session: activeStreamSession,
    initial: await activeStreamSession.load(),
    deliver: (line, projection) => {
      streamed.push(...committedSessionChunks(line, projection, "session", "turn"));
    },
  });
  // A durable cursor must recover even when the answer is the last commit and
  // its best-effort wake hint is lost.
  store.dropNextNotification = true;
  const answered = await responseSession.respondToInteraction(
    {
      idempotencyKey: "raw-answer",
      interactionId: "question",
      subjectRevision: 1,
      value: { data: { answers: { scope: { answers: ["Shared"] } } } },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
  );
  await publisher.publishedThrough(answered.projection.position);
  await publisher[Symbol.asyncDispose]();

  assert.deepEqual(
    streamed.find((chunk) => chunk.type === "tool-output-available"),
    {
      type: "tool-output-available",
      toolCallId: "ask",
      output: {
        ok: true,
        status: "completed",
        data: { answers: { scope: { answers: ["Shared"] } } },
      },
      providerMetadata: undefined,
    },
  );

  const view = (await session.load()).view;
  assert.equal(view.interactions.question?.outcome, "accepted");
  assert.equal(view.calls.ask?.outcome, "completed");
  assert.equal(view.interactions["question-second"]?.status, "open");
  assert.equal(view.calls["ask-second"]?.status, "requested");
  assert.deepEqual(view.calls.ask?.output, {
    ok: true,
    status: "completed",
    data: { answers: { scope: { answers: ["Shared"] } } },
  });
  assert.deepEqual(view.calls.ask?.modelOutput, {
    type: "text",
    value: JSON.stringify({ answers: { scope: { answers: ["Shared"] } } }),
  });
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(Object.keys(view.effects).length, 0);
  assert.deepEqual(store.attempts, []);

  const commitCount = store.commits.length;
  await assert.rejects(
    session.respondToInteraction(
      {
        idempotencyKey: "stale-answer",
        interactionId: "question",
        subjectRevision: 1,
        value: { data: { answers: { scope: { answers: ["Shared"] } } } },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    ),
    RuntimeInteractionResponseStaleError,
  );
  assert.equal(store.commits.length, commitCount);
  assert.equal(store.attempts.length, 0);
});

test("a fork atomically imports one immutable transcript without admitting executable work", async () => {
  const session = new RuntimeSession("forked", new MemoryStore());
  const principal = { type: "user" as const, id: "owner" };
  const history = importedSessionHistory(
    [
      {
        id: "question",
        role: "user",
        parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,aA==" }],
      },
      {
        id: "answer",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "lookup",
            toolCallId: "source-call",
            state: "output-available",
            input: {},
            output: "found",
          },
          {
            type: "dynamic-tool",
            toolName: "apply_patch",
            toolCallId: "patch-call",
            state: "output-available",
            input: "*** Begin Patch\n*** Add File: result.txt\n+done\n*** End Patch",
            output: { ok: true },
          },
        ],
      },
    ],
    "original",
  );
  assert.ok(history.every((entry) => !("text" in entry)));
  assert.deepEqual(history[0]?.parts, [
    { type: "file", mediaType: "image/png", filename: undefined, unavailable: true },
  ]);
  assert.deepEqual(history[1]?.parts, [
    { type: "tool", name: "lookup", input: {}, output: "found" },
    {
      type: "tool",
      name: "apply_patch",
      input: "*** Begin Patch\n*** Add File: result.txt\n+done\n*** End Patch",
      output: { ok: true },
    },
  ]);
  await importSessionFork(session, history, principal);
  assert.equal((await importSessionFork(session, history, principal)).type, "replayed");
  await assert.rejects(importSessionFork(session, [], principal), /different history/);
  const { view, position } = await session.load();
  assert.equal(position, 1);
  assert.match(view.session.latestTurnId!, /^[0-9a-f]{32}$/);
  assert.equal(view.turns[view.session.latestTurnId!]?.outcome, "completed");
  assert.equal(view.deliveries["fork-delivery:forked"]?.outcome, "handled");
  assert.deepEqual(Object.keys(view.calls), []);
});

test("the Session publisher rejects pending and future waits at every owner exit", { timeout: 2000 }, async () => {
  for (const exit of ["abort", "dispose", "eof", "failure"] as const) {
    const store = new MemoryStore();
    const session = new StoredRuntimeSession("owner", store);
    const lost = new Error("fence revoked");
    if (exit === "eof" || exit === "failure") {
      store.subscribe = async function* () {
        if (exit === "failure") throw lost;
        return;
      };
    }
    const ownership = new AbortController();
    const publisher = openSessionCommitPublisher({
      session,
      initial: await session.load(),
      signal: ownership.signal,
      deliver: () => assert.fail(),
    });
    const waiting = assert.rejects(publisher.waitAfter(0), exit === "failure" || exit === "abort" ? lost : /closed/);
    if (exit === "abort") ownership.abort(lost);
    if (exit === "dispose") await publisher[Symbol.asyncDispose]();
    await waiting;
    await assert.rejects(publisher.publishedThrough(1));
    await publisher.publishedThrough(0);
    await publisher[Symbol.asyncDispose]();
  }
});

test("a revoked owner cannot acknowledge an in-flight publication", { timeout: 2000 }, async () => {
  const session = new StoredRuntimeSession("owner", new MemoryStore());
  const ownership = new AbortController();
  const publisher = openSessionCommitPublisher({
    session,
    initial: await session.load(),
    signal: ownership.signal,
    deliver: () => {
      ownership.abort(new Error("superseded"));
    },
  });
  const waiting = assert.rejects(publisher.publishedThrough(1), /superseded/);
  await session.transition({ at: new Date().toISOString(), commitId: "start" }, () =>
    transition([fact("session.started", {})]),
  );
  await waiting;
  await publisher[Symbol.asyncDispose]();
  await assert.rejects(publisher.publishedThrough(1), /superseded/);
});

for (const parked of [true, false])
  test("the publisher observes exactly the prefix won by its park transaction " + parked, async () => {
    const store = new MemoryStore();
    const session = new StoredRuntimeSession("handoff", store);
    const seen: number[] = [];
    await using publisher = openSessionCommitPublisher({
      session,
      initial: await session.load(),
      deliver: (_, view) => {
        seen.push(view.position);
      },
    });
    assert.equal(
      await publisher.park(0, async () => {
        await session.transition({ at: new Date().toISOString(), commitId: "successor" }, () =>
          transition([fact("session.started", {})]),
        );
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        assert.deepEqual(seen, []);
        return parked;
      }),
      parked,
    );
    if (parked) await assert.rejects(publisher.waitAfter(0), /closed/);
    else await publisher.publishedThrough(1);
    assert.deepEqual(seen, parked ? [] : [1]);
  });

test("fork import rejects an unstructured or duplicated transcript before committing", async () => {
  for (const extra of [{ text: "old" }, { text: "untrusted", parts: [{ type: "text", text: "canonical" }] }]) {
    const session = new RuntimeSession("forked", new MemoryStore());
    const invalid = [{ id: "u", role: "user", ...extra }] as unknown as Parameters<typeof importSessionFork>[1];
    await assert.rejects(importSessionFork(session, invalid, { type: "user", id: "owner" }), /schema/);
    assert.equal((await session.load()).position, 0);
  }
});
