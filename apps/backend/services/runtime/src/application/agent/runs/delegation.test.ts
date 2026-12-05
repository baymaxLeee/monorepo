import assert from "node:assert/strict";
import test from "node:test";

import {
  SessionCommands,
  canonicalDigest,
  loadDelegatedTaskWork,
  bootQueuedOwner,
  reconcileTask,
  settleOwnedTurn,
  settleDelegatedTask,
  type DelegationSchedulerPort,
  emptySessionView,
  foldLine,
  RuntimeSessionPositionConflictError,
  SessionExecution,
  StoredRuntimeSession,
  transition,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeSessionProjection,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type SessionView,
} from "@repo/agent-runtime";

import { createSessionDelegationPort } from "./delegation.js";
import { reconcileDelegatedTasks } from "./run.js";

class MemoryStore implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();
  private readonly lines: RuntimeSessionCommit["line"][] = [];
  private readonly committed = new EventTarget();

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
        for (const line of this.lines.slice(position)) {
          if (signal?.aborted) return;
          position++;
          yield line;
        }
        if (!signal?.aborted) await changed;
      }
    } finally {
      this.committed.removeEventListener("commit", wake);
      signal?.removeEventListener("abort", wake);
    }
  }

  async createSession(): Promise<void> {}
  async appendSettings(_sessionId: string, revision: number): Promise<number> {
    return revision + 1;
  }
  async load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return { sessionId, position: this.view.position, view: structuredClone(this.view) };
  }
  async append(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    if (this.commits.has(commit.commitId)) return { type: "already-committed", projection: await this.load(sessionId) };
    if (position !== this.view.position)
      throw new RuntimeSessionPositionConflictError(sessionId, position, this.view.position);
    this.commits.set(commit.commitId, commit.digest);
    this.lines.push(commit.line);
    foldLine(this.view, commit.line, position);
    this.committed.dispatchEvent(new Event("commit"));
    return { type: "committed", projection: await this.load(sessionId) };
  }
  appendWithTurnAttempt(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _attempt: RuntimeTurnAttemptRecord,
  ) {
    return this.append(sessionId, position, commit);
  }
  appendForTurnAttempt(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
  appendAfterTurnAttemptInterruption(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
  appendWithTurnAttemptSettlement(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _settlement: RuntimeTurnAttemptSettlement,
  ) {
    return this.append(sessionId, position, commit);
  }
}

async function fixture(forkTurns: "none" | "all" = "none") {
  const session = new StoredRuntimeSession("parent", new MemoryStore());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "call" }, () =>
    transition([
      { type: "session.started", data: {} },
      { type: "turn.started", data: { cause: { policy: "test" }, follows: null, turnId: "turn" } },
      { type: "model.requested", data: { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 } },
      { type: "model.started", data: { attempt: 0, modelId: "model", modelRunId: "model" } },
      {
        type: "call.requested",
        data: {
          callId: "spawn-call",
          capability: { kind: "tool", name: "spawn_agent" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { task_name: "worker", message: "research", fork_turns: forkTurns },
          inputDigest: canonicalDigest({ task_name: "worker", message: "research", fork_turns: forkTurns }),
          ordinal: 0,
          owner: { modelRunId: "model" },
        },
      },
      {
        type: "call.requested",
        data: {
          callId: "spawn-call-2",
          capability: { kind: "tool", name: "spawn_agent" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { task_name: "worker-2", message: "research two", fork_turns: "none" },
          inputDigest: canonicalDigest({ task_name: "worker-2", message: "research two", fork_turns: "none" }),
          ordinal: 1,
          owner: { modelRunId: "model" },
        },
      },
      {
        type: "call.requested",
        data: {
          callId: "interrupt-call",
          capability: { kind: "tool", name: "interrupt_agent" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { target: "worker" },
          inputDigest: canonicalDigest({ target: "worker" }),
          ordinal: 2,
          owner: { modelRunId: "model" },
        },
      },
      {
        type: "call.requested",
        data: {
          callId: "send-call",
          capability: { kind: "tool", name: "send_message" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { target: "worker", message: "status" },
          inputDigest: canonicalDigest({ target: "worker", message: "status" }),
          ordinal: 3,
          owner: { modelRunId: "model" },
        },
      },
      {
        type: "call.requested",
        data: {
          callId: "followup-call",
          capability: { kind: "tool", name: "followup_task" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { target: "worker", message: "continue" },
          inputDigest: canonicalDigest({ target: "worker", message: "continue" }),
          ordinal: 4,
          owner: { modelRunId: "model" },
        },
      },
      { type: "model.settled", data: { modelRunId: "model", outcome: "completed" } },
    ]),
  );
  return session;
}

test("spawn commits Task and ChildSession, returns immediately, and settles the admission Call", async () => {
  const session = await fixture();
  const kicks: string[] = [];
  const scheduler: DelegationSchedulerPort = {
    kick: ({ taskId }) => kicks.push(taskId),
  };
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    scheduler,
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const view = (await session.load()).view;
  assert.equal(view.calls["spawn-call"]?.status, "settled");
  assert.equal(view.tasks[receipt.taskId]?.status, "running");
  assert.equal(receipt.childSessionId, Object.values(view.childSessions)[0]?.sessionId);
  assert.deepEqual(kicks, [receipt.taskId]);
});

test("journal replay admits one Task after generic execution already started the Call", async () => {
  const session = await fixture();
  await session.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "generic-call-start" }, () =>
    transition([
      {
        type: "call.started",
        data: { callId: "spawn-call", clearedBy: { policy: "cloud:ask-for-approval" } },
      },
      {
        type: "attempt.prepared",
        data: {
          actionDigest: "action",
          attemptId: "spawn-call:attempt:1",
          authorityDigest: "authority",
          callId: "spawn-call",
          ordinal: 1,
          policyRevision: "policy",
          sandboxProfile: ":workspace",
          turnAttemptEpoch: 1,
          workspaceGeneration: "1",
          plan: {
            version: "codex-execution-plan-v3",
            executionContractRevision: "codex-execution-contract-v1",
            sessionId: "parent",
            turnId: "turn",
            modelRunId: null,
            authorizationMode: "ask-for-approval",
            environment: { location: "cloud" },
            callId: "spawn-call",
            tool: { name: "spawn_agent", catalogRevision: "catalog" },
            inputDigest: "input",
            action: { task: "child" },
            actionDigest: "action",
            requestedAuthority: { task: "child" },
            authorityDigest: "authority",
            policyRevision: "policy",
            sandboxProfile: ":workspace",
            workspaceGeneration: "1",
            hostCapabilityDigest: "capability",
            effectClass: "write",
            operationId: "spawn-call",
          },
        },
      },
      { type: "attempt.started", data: { attemptId: "spawn-call:attempt:1" } },
      {
        type: "effect.claimed",
        data: {
          attemptId: "spawn-call:attempt:1",
          callId: "spawn-call",
          effectClass: "write",
          effectId: "spawn-call:effect:1",
          inputDigest: "effect-input",
          operationId: "spawn-call",
        },
      },
    ]),
  );
  const kicked: string[] = [];
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick: ({ taskId }) => kicked.push(taskId) },
    session,
    async () => {},
  );
  const command = {
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none" as const,
    context: { runId: "turn", sessionId: "parent" },
  };

  const first = await port.spawn(command);
  const replay = await port.spawn(command);

  const execution = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    ":workspace",
    "1",
    "ask-for-approval",
    {
      id: "cloud",
      location: "cloud",
      workspace: {
        root: "/workspace",
        access: "read-write",
        isolation: "ephemeral",
        persistence: "session",
        externalSources: "read-only",
      },
      network: { access: "restricted", protocols: ["http", "https"] },
      process: { shell: true, lifetime: "turn", backgroundServices: "turn-scoped" },
      deliverables: "session-file",
      permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
    },
  );
  await execution.settleCallExecution({ callId: command.callId, outcome: "completed", output: first });

  assert.deepEqual(replay, first);
  assert.deepEqual(kicked, [first.taskId]);
  const view = (await session.load()).view;
  assert.equal(view.calls[command.callId]?.status, "settled");
  assert.equal(view.calls[command.callId]?.taskId, first.taskId);
  assert.equal(view.attempts["spawn-call:attempt:1"]?.outcome, "completed");
  assert.equal(view.effects["spawn-call:effect:1"]?.outcome, "completed");
  assert.equal(view.tasks[first.taskId]?.status, "running");
  assert.equal(view.childSessions[first.childSessionId]?.deliveries?.length, 1);
});

test("independent spawn calls admit parallel child tasks without waiting for either child", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick: ({ taskId }) => kicked.push(taskId) },
    session,
    async () => {},
  );
  const receipts = await Promise.all([
    port.spawn({
      callId: "spawn-call",
      taskName: "worker",
      message: "research",
      forkTurns: "none",
      context: { runId: "turn", sessionId: "parent" },
    }),
    port.spawn({
      callId: "spawn-call-2",
      taskName: "worker-2",
      message: "research two",
      forkTurns: "none",
      context: { runId: "turn", sessionId: "parent" },
    }),
  ]);
  assert.equal(new Set(receipts.map((receipt) => receipt.taskId)).size, 2);
  assert.equal(kicked.length, 2);
  assert.equal(Object.values((await session.load()).view.tasks).filter((task) => task.status === "running").length, 2);
});

test("send_message and followup_task persist child activity before rescheduling the child", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick: ({ taskId }) => kicked.push(taskId) },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  assert.deepEqual(
    await port.send({
      callId: "send-call",
      target: receipt.taskId,
      message: "status",
      mode: "queue",
      context: { runId: "turn", sessionId: "parent" },
    }),
    { taskId: receipt.taskId, status: "queued" },
  );
  assert.deepEqual(
    await port.send({
      callId: "followup-call",
      target: receipt.taskId,
      message: "continue",
      mode: "follow-up",
      context: { runId: "turn", sessionId: "parent" },
    }),
    { taskId: receipt.taskId, status: "triggered" },
  );
  const view = (await session.load()).view;
  const child = view.childSessions[receipt.childSessionId];
  assert.equal(child?.deliveries?.length, 3);
  assert.equal(view.calls["send-call"]?.status, "settled");
  assert.equal(view.calls["followup-call"]?.status, "settled");
  assert.deepEqual(kicked, [receipt.taskId, receipt.taskId, receipt.taskId]);
});

test("restart reconciliation discovers persisted work and schedules it without an in-process promise", async () => {
  const session = await fixture();
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const recovered = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.deepEqual(recovered, {
    parentSessionId: "parent",
    parentTurnId: "turn",
    taskId: receipt.taskId,
    childSessionId: receipt.childSessionId,
    forkPosition: null,
    deliveries: [
      {
        callId: "spawn-call",
        childDeliveryId: recovered?.deliveries[0]?.childDeliveryId,
        message: "research",
      },
    ],
  });

  const scheduled: Array<{ parentSessionId: string; taskId: string }> = [];
  await reconcileDelegatedTasks({} as never, {
    list: async () => [{ parentSessionId: "parent", taskId: receipt.taskId }],
    schedule: (parentSessionId, taskId) => scheduled.push({ parentSessionId, taskId }),
  });
  assert.deepEqual(scheduled, [{ parentSessionId: "parent", taskId: receipt.taskId }]);
});

test("child result settlement idles the durable Task exactly once", async () => {
  const session = await fixture();
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const work = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.ok(work);
  assert.equal(await settleDelegatedTask(work, { outcome: "completed", output: { text: "done" } }, session), true);
  assert.equal(await settleDelegatedTask(work, { outcome: "completed", output: { text: "done" } }, session), false);
  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "idle");
  assert.equal(view.calls["spawn-call"]?.status, "settled");
});

test("child failure reports the assignment and leaves the durable Task addressable", async () => {
  const session = await fixture();
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const work = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.ok(work);

  await settleDelegatedTask(
    work,
    { outcome: "failed", error: { code: "CHILD_FAILED", message: "child failed", name: "Error" } },
    session,
  );

  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "idle");
  assert.equal(view.tasks[receipt.taskId]?.outcome, "failed");
  assert.equal(view.calls["spawn-call"]?.status, "settled");
  assert.equal(view.calls["spawn-call"]?.outcome, "completed");
  assert.equal(view.tasks[receipt.taskId]?.error?.code, "CHILD_FAILED");
});

test("follow-up resumes the same ChildSession after an assignment completed", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick: ({ taskId }) => kicked.push(taskId) },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const first = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.ok(first);
  assert.equal(await settleDelegatedTask(first, { outcome: "completed", output: { text: "first" } }, session), true);

  assert.deepEqual(
    await port.send({
      callId: "followup-call",
      target: receipt.taskId,
      message: "continue",
      mode: "follow-up",
      context: { runId: "turn", sessionId: "parent" },
    }),
    { taskId: receipt.taskId, status: "triggered" },
  );
  const resumed = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.ok(resumed);
  assert.equal(resumed.childSessionId, receipt.childSessionId);
  assert.equal(resumed.deliveries.length, 2);
  assert.equal((await session.load()).view.tasks[receipt.taskId]?.status, "running");
  assert.equal(await settleDelegatedTask(resumed, { outcome: "completed", output: { text: "second" } }, session), true);

  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "idle");
  assert.equal(Object.values(view.deliveries).filter((delivery) => "taskId" in (delivery.source ?? {})).length, 2);
  assert.deepEqual(kicked, [receipt.taskId, receipt.taskId]);
});

test("wait_agent observes persisted activity and otherwise reaches its timeout", async () => {
  const session = await fixture();
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const args = { callId: "wait", timeoutMs: 15, context: { runId: "turn", sessionId: "parent" } };
  const waiting = port.wait(args);
  await session.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "outgoing" }, () =>
    transition([
      {
        type: "child.sent",
        data: { callId: "spawn-call", childDeliveryId: "later-delivery", sessionId: receipt.childSessionId },
      },
    ]),
  );
  assert.equal((await waiting).status, "timeout");
  const incoming = port.wait({ ...args, timeoutMs: 500 });
  await session.transition({ at: "2026-12-02T00:00:02.000Z", commitId: "incoming" }, () =>
    transition([
      {
        type: "delivery.admitted",
        data: { deliveryId: "mail", source: { taskId: receipt.taskId, callId: "spawn-call" } },
      },
    ]),
  );
  assert.equal((await incoming).status, "activity");
  assert.equal((await port.wait(args)).status, "activity");
});

test("wait_agent only wakes for steering addressed to its current Turn", async () => {
  const session = await fixture();
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const args = { callId: "wait", timeoutMs: 15, context: { runId: "turn", sessionId: "parent" } };
  const admit = (mode: "follow-up" | "next-turn") =>
    session.transition({ at: "2026-12-02T00:00:02.000Z", commitId: mode }, (view) =>
      SessionCommands.admitTurnInput(view, {
        deliveryId: mode,
        turnId: "turn",
        mode,
        principal: { id: "user", type: "user" },
        parts: [{ kind: "text", text: mode }],
      }),
    );
  const waiting = port.wait(args);
  await admit("next-turn");
  assert.equal((await waiting).status, "timeout");
  assert.equal((await port.wait(args)).status, "timeout");
  const controller = new AbortController();
  const cancelled = port.wait({ ...args, timeoutMs: 500 }, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  const steering = port.wait({ ...args, timeoutMs: 500 });
  await admit("follow-up");
  assert.equal((await steering).status, "input");
  assert.equal((await port.wait(args)).status, "input");
});

test("interrupt_agent enters the persisted Task Call before invoking child cleanup", async () => {
  const session = await fixture();
  const scheduled: string[] = [];
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    {
      kick: ({ taskId }) => scheduled.push(taskId),
    },
    session,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  assert.deepEqual(
    await port.interrupt({
      callId: "interrupt-call",
      target: receipt.taskId,
      context: { runId: "turn", sessionId: "parent" },
    }),
    { taskId: receipt.taskId, status: "interrupted" },
  );
  assert.equal(scheduled.at(-1), receipt.taskId);
  const work = await loadDelegatedTaskWork("parent", receipt.taskId, session);
  assert.equal(work?.deliveries.at(-1)?.callId, "interrupt-call");
  assert.equal(work?.deliveries.at(-1)?.message, undefined);
});

test("recovery dispatches from the parent journal and cancellation drains child work and its inbox", async () => {
  const parent = await fixture("all");
  const port = createSessionDelegationPort(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    parent,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "all",
    context: { runId: "turn", sessionId: "parent" },
  });
  const forkPosition = (await parent.load()).view.childSessions[receipt.childSessionId]!.introducedAt;
  await parent.transition({ at: new Date().toISOString(), commitId: "late-message" }, (view) =>
    SessionCommands.admitTurnInput(view, {
      turnId: "turn",
      deliveryId: "late-message",
      mode: "next-turn",
      parts: [{ kind: "text", text: "later" }],
      principal: { type: "user", id: "user" },
    }),
  );
  assert.ok((await parent.load()).position > forkPosition);
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  const cancelled: string[] = [];
  const host = {
    openChild: async () => child,
    readForkHistory: async (id: string, position: number) => {
      assert.equal(id, parent.sessionId);
      assert.equal(position, forkPosition);
      return [{ id: "original", role: "user" as const, text: "original request" }];
    },
    findChild: async () => child,
    wake: async (id: string) => {
      if (id === child.sessionId)
        await bootQueuedOwner(child, () => ({
          ownerToken: "child-owner",
          settingsRevision: 1,
          workspaceGeneration: "workspace",
        }));
    },
    cancelTurn: async (_id: string, turnId: string) => {
      cancelled.push(turnId);
      await settleOwnedTurn(child, { turnId, attemptEpoch: 1 }, { status: "cancelled", reason: "parent-ended" });
    },
  };
  await Promise.all([reconcileTask(parent, receipt.taskId, host), reconcileTask(parent, receipt.taskId, host)]);
  const turnId = (await child.load()).view.session.latestTurnId!;
  assert.deepEqual(Object.keys((await child.load()).view.turns), [turnId]);
  assert.deepEqual(
    Object.values((await child.load()).view.deliveries)[0]?.history?.map((row) => row.id),
    ["original"],
  );
  await child.transition({ at: new Date().toISOString(), commitId: "queue" }, (view) =>
    SessionCommands.admitTurnInput(view, {
      turnId,
      deliveryId: "later",
      mode: "next-turn",
      parts: [],
      principal: { type: "agent", id: "parent" },
    }),
  );
  await settleOwnedTurn(parent, { turnId: "turn", attemptEpoch: 1 }, { status: "cancelled", reason: "user" });
  await reconcileTask(parent, receipt.taskId, host);
  await reconcileTask(parent, receipt.taskId, host);
  const { view } = await child.load();
  assert.deepEqual(cancelled, [turnId]);
  assert.equal(view.turns[turnId]?.outcome, "cancelled");
  assert.equal(view.deliveries.later?.outcome, "ignored");
  assert.equal(view.session.status, "ended");
});
