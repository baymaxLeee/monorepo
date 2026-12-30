import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";

import {
  AgentTreeController,
  SessionCommands,
  canonicalDigest,
  projectDelegatedTaskStreamFrame,
  runSessionLoop,
  settleOwnedTurn,
  emptySessionView,
  RuntimeSessionPositionConflictError,
  StoredRuntimeSession,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeSessionRead,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type SessionView,
} from "@repo/runtime-core";
import {
  readAgentWork,
  publishAgentCompletion,
  foldLine,
  transition,
  turnRequester,
  type AgentTreeHost,
} from "@repo/runtime-core/testing";

import { createAgentsRoutes } from "../../api/http/routes/agents.js";
import { runs as runsService } from "../../bootstrap/runs.js";
import { sessions as sessionsService } from "../../bootstrap/sessions.js";
import { createTurnHost } from "../../bootstrap/turn-host.js";
import { renewTurnCapabilities } from "../clients/step-provider.js";
import { delegatedTreeStream } from "./delegation.js";
import { closeSql, getSql } from "./index.js";
import { bootCloudTurn } from "./physical.js";
import { PostgresRuntimeSessionJournal } from "./session-journal.js";

const { reconcileDelegatedTasks } = runsService;
const { findStoredChild, openDelegatedSession, runtimeSession } = sessionsService;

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
  async load(sessionId: string): Promise<RuntimeSessionRead<SessionView>> {
    return { sessionId, currentSettingsRevision: 1, position: this.view.position, view: structuredClone(this.view) };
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

function testAgentTools(
  owner: { sessionId: string; turnId: string; attemptEpoch: number },
  scheduler: { kick(input: { parentSessionId: string; taskId: string }): void },
  session: StoredRuntimeSession,
  wake: (id: string) => Promise<void>,
  parent?: { sessionId: string; taskId: string },
) {
  class TestController extends AgentTreeController<Record<string, unknown>> {
    override schedule(parentSessionId: string, taskId: string) {
      scheduler.kick({ parentSessionId, taskId });
    }
  }
  return new TestController({
    open: () => session,
    parentOf: async () => parent,
    openChild: async () => {
      throw new Error("test controller did not reconcile a child");
    },
    readForkHistory: async () => [],
    wake,
    findChild: async () => null,
    cancelTurn: async () => {},
  }).tools(owner, session);
}

function reconcileAgent(parent: StoredRuntimeSession, taskId: string, host: Omit<AgentTreeHost, "open" | "parentOf">) {
  return new AgentTreeController({
    ...host,
    open: () => parent,
    parentOf: async () => null,
  }).reconcile(parent.sessionId, taskId);
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (accept(value)) return value;
    await nextTick();
  }
  throw new Error("condition did not settle");
}

async function fixture(
  forkTurns: "none" | "all" = "none",
  session = new StoredRuntimeSession("parent", new MemoryStore()),
) {
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "call" }, () =>
    transition([
      { type: "session.started", data: {} },
      { type: "delivery.admitted", data: { deliveryId: "user-input", principal: { type: "user", id: "user" } } },
      { type: "turn.started", data: { cause: { deliveryId: "user-input" }, follows: null, turnId: "turn" } },
      { type: "delivery.consumed", data: { deliveryId: "user-input", turnId: "turn", parts: [] } },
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
      {
        type: "call.requested",
        data: {
          callId: "spawn-call-3",
          capability: { kind: "tool", name: "spawn_agent" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: { task_name: "worker-3", message: "research three", fork_turns: "none" },
          inputDigest: canonicalDigest({ task_name: "worker-3", message: "research three", fork_turns: "none" }),
          ordinal: 5,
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
  const scheduler: Parameters<typeof testAgentTools>[1] = {
    kick: ({ taskId }) => kicks.push(taskId),
  };
  const port = testAgentTools(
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

test("delegation replay has one Task and child Delivery without a physical dispatch", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = testAgentTools(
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

  assert.deepEqual(replay, first);
  assert.deepEqual(kicked, [first.taskId]);
  const view = (await session.load()).view;
  assert.equal(view.calls[command.callId]?.status, "settled");
  assert.equal(view.calls[command.callId]?.taskId, first.taskId);
  assert.deepEqual(view.attempts, {});
  assert.deepEqual(view.effects, {});
  assert.equal(view.tasks[first.taskId]?.status, "running");
  assert.equal(view.childSessions[first.childSessionId]?.deliveries?.length, 1);
});

test(
  "Postgres siblings compete for the last execution slot and idle tasks release it",
  {
    skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
    timeout: 8000,
  },
  async () => {
    const journal = new PostgresRuntimeSessionJournal();
    // Use a fresh test pool so every competing connection inherits the same non-default isolation.
    await closeSql();
    getSql().options.connection.default_transaction_isolation = "repeatable read";
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const at = new Date().toISOString();
    try {
      const [defaults] = await getSql()`SHOW transaction_isolation`;
      assert.equal(defaults.transaction_isolation, "repeatable read");
      const [root, left, right] = await Promise.all(
        ids.map(async (sessionId) => {
          await journal.createSession({
            sessionId,
            settings: {
              providerId: "provider",
              model: "model",
              reasoningEffort: "high",
              authorizationMode: "ask-for-approval",
            },
          });
          return fixture("none", new StoredRuntimeSession(sessionId, journal));
        }),
      );
      const spawn = (session: StoredRuntimeSession, id: string, callId = "spawn-call") =>
        session.transition({ at, commitId: id }, (view) =>
          SessionCommands.startTask(view, {
            callId,
            taskId: id,
            name: id,
            kind: "agent",
            child: { sessionId: id, deliveryId: id, name: id },
          }),
        );
      await spawn(root, left.sessionId);
      await spawn(root, right.sessionId, "spawn-call-2");
      const attempts = await Promise.allSettled([spawn(left, randomUUID()), spawn(right, randomUUID())]);
      assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
      assert.match(String(attempts.find((r) => r.status === "rejected")?.reason), /agent thread limit reached/);
      const [winner, loser] = attempts[0].status === "fulfilled" ? [left, right] : [right, left];
      const taskId = Object.keys((await winner.load()).view.tasks)[0];
      assert.equal(Object.keys((await loser.load()).view.childSessions).length, 0);
      const finish = (
        session: StoredRuntimeSession,
        taskId: string,
        result: Parameters<typeof SessionCommands.completeTaskAssignment>[1]["result"],
      ) =>
        session.transition({ at, commitId: randomUUID() }, (view) =>
          SessionCommands.completeTaskAssignment(view, {
            taskId,
            deliveryId: randomUUID(),
            result,
          }),
        );
      // Capacity is shared, but activity in another branch does not belong to the waiter.
      const controller = new AgentTreeController({
        open: () => assert.fail("wait must not open a different Session"),
        parentOf: async () => null,
        openChild: async () => assert.fail(),
        findChild: async () => null,
        readForkHistory: async () => [],
        wake: async () => assert.fail(),
        cancelTurn: async () => assert.fail(),
      });
      try {
        const port = controller.tools({ sessionId: loser.sessionId, turnId: "turn", attemptEpoch: 1 }, loser);
        const waiting = port.wait({ callId: "wait", timeoutMs: 200, context: {} });
        await finish(winner, taskId, { outcome: "completed" });
        const result = await waiting;
        assert.equal(result.status, "timeout");
        assert.deepEqual(result.tasks, []);
      } finally {
        await controller.close();
      }
      const otherId = randomUUID();
      await spawn(loser, otherId);
      const resume = () =>
        winner.transition({ at, commitId: randomUUID() }, (view) =>
          SessionCommands.startTaskCall(view, {
            callId: "followup-call",
            taskId,
            childDelivery: { sessionId: taskId, deliveryId: randomUUID() },
            receipt: { taskId, status: "triggered" },
          }),
        );
      await assert.rejects(resume(), /agent thread limit reached/);
      await finish(loser, otherId, { outcome: "cancelled", reason: "interrupted" });
      await resume();
      assert.equal((await winner.load()).view.tasks[taskId].status, "running");
      await finish(winner, taskId, {
        outcome: "failed",
        error: { code: "model_connection_failed", message: "provider unavailable" },
      });
      await spawn(root, randomUUID(), "spawn-call-3");
      assert.equal(Object.keys((await root.load()).view.childSessions).length, 3);
    } finally {
      await getSql()`DELETE FROM sessions WHERE id IN ${getSql()(ids)}`;
      await closeSql();
    }
  },
);

test(
  "Postgres recovers a refused child startup with late mail and publishes one failure",
  {
    skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
  },
  async () => {
    const parentId = randomUUID();
    const childId = randomUUID();
    const journal = new PostgresRuntimeSessionJournal();
    const controller = () =>
      new AgentTreeController({
        open: runtimeSession,
        parentOf: async () => null,
        openChild: openDelegatedSession,
        findChild: findStoredChild,
        readForkHistory: async () => [],
        cancelTurn: async () => assert.fail(),
        wake: async () => assert.fail("the refused assignment must not launch"),
      });
    const first = controller();
    const recovered = controller();
    try {
      await journal.createSession({
        sessionId: parentId,
        settings: {
          providerId: "provider",
          model: "model",
          reasoningEffort: "high",
          authorizationMode: "ask-for-approval",
        },
      });
      const parent = await fixture("none", runtimeSession(parentId));
      const at = new Date().toISOString();
      await parent.transition({ at, commitId: "start" }, (view) =>
        SessionCommands.startTask(view, {
          callId: "spawn-call",
          taskId: "task",
          name: "worker",
          kind: "agent",
          child: { sessionId: childId, deliveryId: "initial", name: "worker" },
        }),
      );
      // Lose the original controller after physical delivery, before parent settlement.
      await first.reconcile(parentId, "task", async () => {});
      await first.close();
      const attempt = (status: number) =>
        bootCloudTurn(
          childId,
          async () => {
            await renewTurnCapabilities(parentId, "provider", undefined, async () => new Response(null, { status }));
            assert.fail("the test provider did not authorize a Turn");
          },
          async () => assert.fail(),
        );
      for (const status of [409, 503]) {
        await assert.rejects(attempt(status), /authorization failed/);
        assert.equal((await runtimeSession(childId).load()).view.deliveries.initial.status, "admitted");
      }
      assert.equal(await attempt(403), null);
      const stale = await readAgentWork(parentId, "task", parent);
      assert.ok(stale);
      await parent.transition({ at, commitId: "send" }, (view) =>
        SessionCommands.startTaskCall(view, {
          callId: "send-call",
          taskId: "task",
          childDelivery: { sessionId: childId, deliveryId: "late" },
          receipt: { taskId: "task", status: "queued" },
        }),
      );
      assert.equal(await publishAgentCompletion(stale, { outcome: "completed" }, parent), false);
      await recovered.reconcile(parentId, "task");
      await recovered.reconcile(parentId, "task");
      const projection = await runtimeSession(childId).load();
      const child = projection.view;
      assert.equal(Object.keys(child.turns).length, 0);
      assert.equal(child.deliveries.initial.outcome, "failed");
      assert.equal(child.deliveries.late.outcome, "failed");
      const frame = projectDelegatedTaskStreamFrame(childId, projection, () => assert.fail("no Turn started"));
      assert.equal(frame.status, "failed");
      const { view } = await parent.load();
      assert.equal(view.tasks.task.status, "ended");
      assert.equal(view.tasks.task.error?.code, "DELEGATED_CHILD_START_FAILED");
      assert.equal(view.calls["spawn-call"].outcome, "completed");
      const reports = Object.values(view.deliveries).filter((row) => row.source && "taskId" in row.source);
      assert.equal(reports.length, 1);
      assert.match(JSON.stringify(reports[0].parts), /403/);
    } finally {
      await first.close();
      await recovered.close();
      await getSql()`DELETE FROM sessions WHERE id IN (${parentId},${childId})`;
      await closeSql();
    }
  },
);

test("repeated schedules serialize reconciliation and drain work that arrived in flight", async () => {
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  let releaseFirst!: () => void;
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markSecondStarted!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    markSecondStarted = resolve;
  });
  class ScheduledController extends AgentTreeController {
    override async reconcile() {
      runs++;
      running++;
      maxRunning = Math.max(maxRunning, running);
      try {
        if (runs === 1) await first;
        else markSecondStarted();
      } finally {
        running--;
      }
    }
  }
  const controller = new ScheduledController({} as AgentTreeHost);

  controller.schedule("parent", "task");
  controller.schedule("parent", "task");
  assert.equal(runs, 1);
  releaseFirst();
  await secondStarted;

  assert.equal(runs, 2);
  assert.equal(maxRunning, 1);
});

test("successive Cloud scans share the in-flight task reconciliation", async (t) => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reconcile = t.mock.method(AgentTreeController.prototype, "reconcile", () => blocked);
  const catalog = {} as Parameters<typeof reconcileDelegatedTasks>[0];
  const deps = { list: async () => [{ parentSessionId: "parent", taskId: "task" }] };
  try {
    await reconcileDelegatedTasks(catalog, deps);
    await reconcileDelegatedTasks(catalog, deps);
    assert.equal(reconcile.mock.callCount(), 1);
  } finally {
    release();
    await nextTick();
  }
  assert.equal(reconcile.mock.callCount(), 2);
});

test("a deleted parent ends scheduled reconciliation without retrying", async () => {
  let retries = 0;
  const controller = new AgentTreeController({
    open: () => {
      throw new Error("parent deleted");
    },
    findChild: async () => null,
    waitBeforeRetry: async () => {
      retries++;
      throw new Error("retry after deletion");
    },
    parentOf: async () => null,
    openChild: async () => assert.fail(),
    readForkHistory: async () => [],
    wake: async () => assert.fail(),
    cancelTurn: async () => assert.fail(),
  });
  controller.schedule("deleted", "task");
  await nextTick();
  await controller.close();
  assert.equal(retries, 0);
});

test("closing the controller drains backoff and prevents queued and future retries", async () => {
  let attempts = 0;
  class FailingController extends AgentTreeController {
    override async reconcile() {
      attempts++;
      throw new Error("temporary failure");
    }
  }
  const parent = await fixture();
  const controller = new FailingController({
    open: () => parent,
    findChild: async () => parent,
    parentOf: async () => null,
    openChild: async () => assert.fail(),
    readForkHistory: async () => [],
    wake: async () => assert.fail(),
    cancelTurn: async () => assert.fail(),
  });
  controller.schedule("parent", "task");
  await nextTick();
  controller.schedule("parent", "task");
  await controller.close();
  controller.schedule("parent", "task");
  assert.equal(attempts, 1);
});

test("send_message persists child activity only while the delegated task is running", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = testAgentTools(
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
  await assert.rejects(
    port.send({
      callId: "followup-call",
      target: receipt.taskId,
      message: "continue",
      mode: "follow-up",
      context: { runId: "turn", sessionId: "parent" },
    }),
    /followup_task requires delegated task .* to be idle/,
  );
  const view = (await session.load()).view;
  const child = view.childSessions[receipt.childSessionId];
  assert.equal(child?.deliveries?.length, 2);
  assert.equal(view.calls["send-call"]?.status, "settled");
  assert.equal(view.calls["followup-call"]?.status, "requested");
  assert.deepEqual(kicked, [receipt.taskId, receipt.taskId]);
  assert.deepEqual(
    (await readAgentWork("parent", receipt.taskId, session))?.deliveries.map((delivery) => delivery.mode),
    ["trigger-turn", "wake-worker"],
  );
});

test("running child input uses mailbox delivery without steering its active Turn", async () => {
  const parent = await fixture();
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    parent,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  const wakes: string[] = [];
  const host = {
    openChild: async () => child,
    readForkHistory: async () => [],
    findChild: async () => child,
    wake: async (id: string) => {
      wakes.push(id);
      if (id === child.sessionId && !(await child.load()).view.session.latestTurnId)
        await runSessionLoop(child, {
          resume() {},
          async prepare() {
            return { physical: { settingsRevision: 1 }, prepared: undefined };
          },
        });
    },
    cancelTurn: async () => {},
  };

  await reconcileAgent(parent, receipt.taskId, host);
  assert.ok((await child.load()).view.session.latestTurnId);
  assert.deepEqual(wakes, [receipt.childSessionId]);

  await port.send({
    callId: "send-call",
    target: receipt.taskId,
    message: "status",
    mode: "queue",
    context: { runId: "turn", sessionId: "parent" },
  });
  await reconcileAgent(parent, receipt.taskId, host);
  const queued = Object.values((await child.load()).view.deliveries).find(
    (delivery) => delivery.parts?.[0]?.kind === "text" && delivery.parts[0].text === "status",
  );
  assert.equal(queued?.status, "admitted");
  assert.equal(queued?.source && "turnInput" in queued.source, false);
  assert.deepEqual(queued?.source && "agentMessage" in queued.source ? queued.source.agentMessage : undefined, {
    callId: "send-call",
    sender: "parent",
    taskId: receipt.taskId,
    taskName: "worker",
  });
  assert.deepEqual(wakes, [receipt.childSessionId, receipt.childSessionId]);
});

test("an accepted running-child send survives the child settling before physical delivery", async () => {
  const parent = await fixture();
  const context = { runId: "turn", sessionId: "parent" };
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    parent,
    async () => {},
  );
  const { taskId, childSessionId } = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context,
  });
  const child = new StoredRuntimeSession(childSessionId, new MemoryStore());
  const tree = new AgentTreeController({
    open: () => parent,
    parentOf: async () => null,
    openChild: async () => child,
    findChild: async () => child,
    readForkHistory: async () => [],
    cancelTurn: async () => {},
    wake: async () => {
      await runSessionLoop(child, {
        resume() {},
        async prepare() {
          return { physical: { settingsRevision: 1 }, prepared: undefined };
        },
      });
    },
  });
  try {
    await tree.reconcile("parent", taskId);
    const initial = await child.load();
    const turnId = initial.view.session.latestTurnId!;
    await port.send({ callId: "send-call", target: taskId, message: "status", mode: "queue", context });
    await settleOwnedTurn(
      child,
      { turnId, attemptEpoch: 1 },
      { status: "completed", position: initial.position, reply: [] },
    );
    await tree.reconcile("parent", taskId);
    const { view } = await child.load();
    assert.equal(view.session.turnCount, 2);
    assert.notEqual(view.session.latestTurnId, turnId);
    const mail = Object.values(view.deliveries).filter((d) => d.source && "agentMessage" in d.source);
    assert.equal(mail.length, 1);
    assert.equal(mail[0]?.turnId, view.session.latestTurnId);
  } finally {
    await tree.close();
  }
});

test("successful completion only updates activity and never forwards final text or wakes the parent", async () => {
  const parent = await fixture();
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    parent,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  const wakes: string[] = [];
  const host = {
    openChild: async () => child,
    readForkHistory: async () => [],
    findChild: async () => child,
    wake: async (id: string) => {
      wakes.push(id);
      await runSessionLoop(child, {
        resume() {},
        async prepare() {
          return { physical: { settingsRevision: 1 }, prepared: undefined };
        },
      });
    },
    cancelTurn: async () => {},
  };
  await reconcileAgent(parent, receipt.taskId, host);
  const turnId = (await child.load()).view.session.latestTurnId!;
  await settleOwnedTurn(
    child,
    { turnId, attemptEpoch: 1 },
    {
      status: "completed",
      position: (await child.load()).position,
      reply: [],
    },
  );
  await reconcileAgent(parent, receipt.taskId, host);
  const completion = Object.values((await parent.load()).view.deliveries).find(
    (delivery) => delivery.source && "taskId" in delivery.source,
  );
  assert.equal(completion, undefined);
  assert.deepEqual(wakes, [receipt.childSessionId]);
});

test("restart reconciliation discovers persisted work and schedules it without an in-process promise", async () => {
  const session = await fixture();
  const port = testAgentTools(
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
  const recovered = await readAgentWork("parent", receipt.taskId, session);
  assert.deepEqual(recovered, {
    parentSessionId: "parent",
    parentTurnId: "turn",
    taskId: receipt.taskId,
    taskName: "worker",
    childSessionId: receipt.childSessionId,
    forkPosition: null,
    deliveries: [
      {
        callId: "spawn-call",
        childDeliveryId: recovered?.deliveries[0]?.childDeliveryId,
        kind: "assignment",
        message: "research",
        mode: "trigger-turn",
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

test("reconciliation retains the canonical child and retries transient delivery failure", async () => {
  const parent = await fixture("all");
  const port = testAgentTools(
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
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  let openChildren = 0;
  let failHistory = true;
  let errors = 0;
  let resolveWake!: () => void;
  const woke = new Promise<void>((resolve) => {
    resolveWake = resolve;
  });
  const controller = new AgentTreeController({
    open: () => parent,
    parentOf: async () => null,
    openChild: async () => {
      openChildren++;
      return child;
    },
    readForkHistory: async () => {
      if (failHistory) throw new Error("fork history unavailable");
      return [];
    },
    wake: async (id) => {
      if (id === child.sessionId) {
        await runSessionLoop(child, {
          resume() {},
          async prepare() {
            return { physical: { settingsRevision: 1 }, prepared: undefined };
          },
        });
        resolveWake();
      }
    },
    findChild: async () => child,
    cancelTurn: async () => {},
    waitBeforeRetry: async (attempt) => {
      assert.equal(attempt, 1);
      failHistory = false;
    },
    onError: () => {
      errors++;
    },
  });

  controller.schedule(parent.sessionId, receipt.taskId);
  await woke;
  assert.equal(openChildren, 2);
  assert.equal(errors, 1);
  assert.equal(Object.keys((await child.load()).view.turns).length, 1);
});

test("late child interactions remain owned only by the ChildSession", async () => {
  const parent = await fixture();
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    parent,
    async () => {},
  );
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  const controller = new AgentTreeController({
    open: (id) => (id === child.sessionId ? child : parent),
    parentOf: async () => null,
    openChild: async () => child,
    readForkHistory: async () => [],
    wake: async () => {},
    findChild: async () => child,
    cancelTurn: async () => {},
  });

  await controller.reconcile(parent.sessionId, receipt.taskId);
  const owner = await runSessionLoop(child, {
    resume() {},
    async prepare() {
      return { physical: { settingsRevision: 1 }, prepared: undefined };
    },
  });
  assert.ok(owner);
  const action = { path: "note.md" };
  const authority = { workspace: "write" };
  const inputDigest = canonicalDigest(action);
  const actionDigest = canonicalDigest(action);
  const authorityDigest = canonicalDigest(authority);
  await child.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "child-approval" }, () =>
    transition([
      {
        type: "model.requested",
        data: { modelRunId: "child-model", owner: { turnId: owner.attempt.turnId }, settingsRevision: 1 },
      },
      { type: "model.started", data: { attempt: 0, modelId: "model", modelRunId: "child-model" } },
      {
        type: "call.requested",
        data: {
          callId: "child-write",
          capability: { kind: "tool", name: "write_file" },
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: action,
          inputDigest,
          ordinal: 0,
          owner: { modelRunId: "child-model" },
        },
      },
      {
        type: "interaction.opened",
        data: {
          interactionId: "child-approval",
          subject: { callId: "child-write" },
          subjectRevision: 1,
          request: {
            kind: "approval",
            prompt: "Allow write_file?",
            display: "confirmation",
            options: [
              { id: "accept", label: "Allow" },
              { id: "approve-for-session", label: "Allow for session" },
              { id: "decline", label: "Deny" },
            ],
          },
          audience: { principals: [{ type: "user", id: "user" }] },
          approvalBinding: {
            callId: "child-write",
            inputDigest,
            actionDigest,
            authorityDigest,
            policyRevision: "policy",
          },
          approvalPlan: {
            version: "execution-plan-v4",
            sessionId: child.sessionId,
            turnId: owner.attempt.turnId,
            modelRunId: "child-model",
            callId: "child-write",
            tool: { name: "write_file", catalogRevision: "catalog" },
            inputDigest,
            action,
            actionDigest,
            authority,
            authorityDigest,
            policyRevision: "policy",
            sandboxProfile: "workspace-write",
            workspaceGeneration: "workspace",
            hostCapabilityDigest: "capability",
            executionContractRevision: "execution-contract-v1",
            effectClass: "write",
            operationId: "child-write",
            authorizationMode: "ask-for-approval",
            environment: { id: "cloud" },
          },
        },
      },
      { type: "model.settled", data: { modelRunId: "child-model", outcome: "completed" } },
    ]),
  );
  const parentView = (await parent.load()).view;
  assert.equal(parentView.interactions["child-approval"], undefined);
  assert.equal((await child.load()).view.interactions["child-approval"]?.status, "open");
  await controller.close();
});

test("child result settlement idles the durable Task exactly once", async () => {
  const session = await fixture();
  const port = testAgentTools(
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
  const work = await readAgentWork("parent", receipt.taskId, session);
  assert.ok(work);
  assert.equal(await publishAgentCompletion(work, { outcome: "completed" }, session), true);
  assert.equal(await publishAgentCompletion(work, { outcome: "completed" }, session), false);
  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "idle");
  assert.equal(view.calls["spawn-call"]?.status, "settled");
});

test("child failure ends the Task, reports once and rejects follow-up", async () => {
  const session = await fixture();
  const port = testAgentTools(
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
  const work = await readAgentWork("parent", receipt.taskId, session);
  assert.ok(work);

  await publishAgentCompletion(
    work,
    { outcome: "failed", error: { code: "CHILD_FAILED", message: "child failed", name: "Error" } },
    session,
  );

  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "ended");
  assert.equal(view.tasks[receipt.taskId]?.outcome, "failed");
  assert.equal(view.calls["spawn-call"]?.status, "settled");
  assert.equal(view.calls["spawn-call"]?.outcome, "completed");
  assert.equal(view.tasks[receipt.taskId]?.error?.code, "CHILD_FAILED");
  assert.equal(await publishAgentCompletion(work, { outcome: "cancelled" }, session), false);
  await assert.rejects(
    port.send({
      callId: "followup-call",
      target: receipt.taskId,
      message: "retry",
      mode: "follow-up",
      context: { runId: "turn", sessionId: "parent" },
    }),
    /already ended/,
  );
});

test("follow-up resumes the same ChildSession after an assignment completed", async () => {
  const session = await fixture();
  const kicked: string[] = [];
  const port = testAgentTools(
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
  const first = await readAgentWork("parent", receipt.taskId, session);
  assert.ok(first);
  assert.equal(await publishAgentCompletion(first, { outcome: "completed" }, session), true);

  await assert.rejects(
    port.send({
      callId: "send-call",
      target: receipt.taskId,
      message: "late ordinary message",
      mode: "queue",
      context: { runId: "turn", sessionId: "parent" },
    }),
    /send_message requires delegated task .* to be running; use followup_task/,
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
  const resumed = await readAgentWork("parent", receipt.taskId, session);
  assert.ok(resumed);
  assert.equal(resumed.childSessionId, receipt.childSessionId);
  assert.equal(resumed.deliveries.length, 2);
  assert.equal((await session.load()).view.tasks[receipt.taskId]?.status, "running");
  assert.equal(await publishAgentCompletion(resumed, { outcome: "completed" }, session), true);

  const view = (await session.load()).view;
  assert.equal(view.tasks[receipt.taskId]?.status, "idle");
  assert.equal(Object.values(view.deliveries).filter((delivery) => "taskId" in (delivery.source ?? {})).length, 0);
  assert.deepEqual(kicked, [receipt.taskId, receipt.taskId]);
});

test("an immediate idle-to-follow-up transition installs a fresh child watcher", async () => {
  const parent = await fixture();
  const child = new StoredRuntimeSession("child", new MemoryStore());
  const host: AgentTreeHost = {
    open: () => parent,
    parentOf: async () => null,
    openChild: async () => child,
    readForkHistory: async () => [],
    findChild: async () => child,
    wake: async () => {
      await runSessionLoop(child, {
        resume() {},
        async prepare() {
          return { physical: { settingsRevision: 1 }, prepared: undefined };
        },
      });
    },
    cancelTurn: async () => {},
  };
  const controller = new AgentTreeController<Record<string, unknown>>(host);
  const port = controller.tools({ sessionId: "parent", turnId: "turn", attemptEpoch: 1 }, parent);
  const receipt = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context: { runId: "turn", sessionId: "parent" },
  });
  const firstTurnId = await eventually(
    async () => (await child.load()).view.session.latestTurnId,
    (value): value is string => typeof value === "string",
  );
  assert.ok(firstTurnId);
  await settleOwnedTurn(
    child,
    { turnId: firstTurnId, attemptEpoch: 1 },
    { status: "completed", position: (await child.load()).position, reply: [] },
  );
  await eventually(
    async () => (await parent.load()).view.tasks[receipt.taskId]?.status,
    (value) => value === "idle",
  );

  await port.send({
    callId: "followup-call",
    target: receipt.taskId,
    message: "continue",
    mode: "follow-up",
    context: { runId: "turn", sessionId: "parent" },
  });
  const secondTurnId = await eventually(
    async () => (await child.load()).view.session.latestTurnId,
    (value): value is string => typeof value === "string" && value !== firstTurnId,
  );
  assert.ok(secondTurnId);
  assert.deepEqual(turnRequester((await child.load()).view, secondTurnId), { type: "user", id: "user" });
  await settleOwnedTurn(
    child,
    { turnId: secondTurnId, attemptEpoch: 1 },
    { status: "completed", position: (await child.load()).position, reply: [] },
  );
  await eventually(
    async () => (await parent.load()).view.tasks[receipt.taskId]?.status,
    (value) => value === "idle",
  );
  assert.equal(
    Object.values((await parent.load()).view.deliveries).filter((delivery) => "taskId" in (delivery.source ?? {}))
      .length,
    0,
  );
  await controller.close();
});

test("followup cannot target the parent and upstream mail requires an admitted send_message", async () => {
  const session = await fixture();
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
    { sessionId: "root", taskId: "worker" },
  );
  const context = { runId: "turn", sessionId: "parent" };
  await assert.rejects(
    port.send({ callId: "followup-call", mode: "follow-up", target: "parent", message: "continue", context }),
    /followup_task.*child/,
  );
  await assert.rejects(
    port.send({ callId: "followup-call", mode: "queue", target: "parent", message: "continue", context }),
    /does not match the admitted send_message Call/,
  );
});

test("wait_agent returns child completion across the subscription boundary and after completion", async () => {
  const session = await fixture();
  const context = { runId: "turn", sessionId: "parent" };
  const port = testAgentTools(
    { sessionId: context.sessionId, turnId: context.runId, attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const { taskId } = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context,
  });
  const work = await readAgentWork("parent", taskId, session);
  assert.ok(work);
  const args = { callId: "wait", timeoutMs: 80, context };
  const waiting = port.wait(args);
  await publishAgentCompletion(work, { outcome: "completed" }, session);
  for (const result of [await waiting, await port.wait(args)]) {
    assert.equal(result.status, "activity");
    assert.equal(result.tasks.find((task) => task.taskId === taskId)?.status, "idle");
  }
});

test("wait_agent sees completion during its model request while another child is still running", async () => {
  const session = await fixture();
  const context = { runId: "turn", sessionId: "parent" };
  const port = testAgentTools(
    { sessionId: "parent", turnId: "turn", attemptEpoch: 1 },
    { kick() {} },
    session,
    async () => {},
  );
  const { taskId } = await port.spawn({
    callId: "spawn-call",
    taskName: "worker",
    message: "research",
    forkTurns: "none",
    context,
  });
  await port.spawn({
    callId: "spawn-call-2",
    taskName: "worker-2",
    message: "research two",
    forkTurns: "none",
    context,
  });
  const work = await readAgentWork("parent", taskId, session);
  assert.ok(work);
  await session.transition({ at: new Date().toISOString(), commitId: "waiting-model" }, () =>
    transition([
      { type: "model.requested", data: { modelRunId: "waiting", owner: { turnId: "turn" }, settingsRevision: 1 } },
      { type: "model.started", data: { modelRunId: "waiting", attempt: 0, modelId: "model" } },
    ]),
  );
  await publishAgentCompletion(work, { outcome: "completed" }, session);
  await session.transition({ at: new Date().toISOString(), commitId: "waiting-call" }, () =>
    transition([
      {
        type: "call.requested",
        data: {
          callId: "wait",
          capability: { kind: "control", name: "wait_agent" },
          ordinal: 0,
          catalogRevision: "catalog",
          executionOwner: "runtime",
          input: {},
          inputDigest: canonicalDigest({}),
          owner: { modelRunId: "waiting" },
        },
      },
      { type: "model.settled", data: { modelRunId: "waiting", outcome: "completed" } },
    ]),
  );
  const result = await port.wait({ callId: "wait", timeoutMs: 30, context });
  assert.equal(result.status, "activity");
  assert.deepEqual(result.tasks.map((task) => task.status).sort(), ["idle", "working"]);
});

test("wait_agent wakes on silent completion from a cancelled parent Turn without replaying stale activity", async () => {
  const session = await fixture();
  const tools = (turnId: string) =>
    testAgentTools({ sessionId: "parent", turnId, attemptEpoch: 1 }, { kick() {} }, session, async () => {});
  const port = tools("turn");
  const work = [];
  for (const [key, word] of [
    ["", ""],
    ["-2", " two"],
    ["-3", " three"],
  ]) {
    const receipt = await port.spawn({
      callId: "spawn-call" + key,
      taskName: "worker" + key,
      message: "research" + word,
      forkTurns: "none",
      context: {},
    });
    const task = await readAgentWork("parent", receipt.taskId, session);
    assert.ok(task);
    work.push(task);
  }
  await settleOwnedTurn(session, { turnId: "turn", attemptEpoch: 1 }, { status: "cancelled", reason: "user" });
  await session.transition({ at: new Date().toISOString(), commitId: "next" }, () =>
    transition([{ type: "turn.started", data: { turnId: "next", cause: { policy: "test" }, follows: "turn" } }]),
  );
  const args = { callId: "wait", timeoutMs: 100, context: {} };
  const next = tools("next");
  const waiting = next.wait(args);
  await nextTick();
  await publishAgentCompletion(work[0], { outcome: "completed" }, session);
  const result = await waiting;
  assert.equal(result.status, "activity");
  assert.deepEqual(result.tasks.map((t) => t.status).sort(), ["idle", "working", "working"]);
  assert.equal((await next.wait({ ...args, timeoutMs: 10 })).status, "timeout");
});

test("wait_agent observes persisted activity and otherwise reaches its timeout", async () => {
  const session = await fixture();
  const port = testAgentTools(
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

  await session.transition({ at: "2026-12-02T00:00:03.000Z", commitId: "ordinary-agent-mail" }, () =>
    transition([
      {
        type: "delivery.admitted",
        data: {
          deliveryId: "ordinary-agent-mail",
          source: {
            agentMessage: {
              callId: "spawn-call",
              sender: "child",
              taskId: receipt.taskId,
              taskName: "worker",
            },
          },
        },
      },
    ]),
  );
  assert.equal((await port.wait(args)).status, "activity");
});

test("wait_agent only wakes for steering addressed to its current Turn", async () => {
  const session = await fixture();
  const port = testAgentTools(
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
  const port = testAgentTools(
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
  const work = await readAgentWork("parent", receipt.taskId, session);
  assert.equal(work?.deliveries.at(-1)?.callId, "interrupt-call");
  assert.equal(work?.deliveries.at(-1)?.mode, "interrupt");
  const child = new StoredRuntimeSession(receipt.childSessionId, new MemoryStore());
  await reconcileAgent(session, receipt.taskId, {
    openChild: async () => child,
    findChild: async () => child,
    readForkHistory: async () => [],
    cancelTurn: async () => assert.fail("there is no active Turn to cancel"),
    wake: async () => assert.fail("interrupted work must not launch"),
  });
  const projection = await child.load();
  assert.equal(projection.view.session.turnCount, 0);
  assert.equal(
    projectDelegatedTaskStreamFrame(child.sessionId, projection, () => assert.fail("no Turn started")).status,
    "cancelled",
  );
  const { view } = await session.load();
  assert.equal(view.tasks[receipt.taskId].status, "ended");
  assert.equal(view.tasks[receipt.taskId].outcome, "cancelled");
});

test("recovery dispatches from the parent journal and parent Turn cancellation preserves the child actor", async () => {
  const parent = await fixture("all");
  const port = testAgentTools(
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
      return [{ id: "original", role: "user" as const, parts: [{ type: "text" as const, text: "original request" }] }];
    },
    findChild: async () => child,
    wake: async (id: string) => {
      if (id === child.sessionId)
        await runSessionLoop(child, {
          resume() {},
          async prepare() {
            return { physical: { settingsRevision: 1 }, prepared: undefined };
          },
        });
    },
    cancelTurn: async (_id: string, turnId: string) => {
      cancelled.push(turnId);
      await settleOwnedTurn(child, { turnId, attemptEpoch: 1 }, { status: "cancelled", reason: "parent-ended" });
    },
  };
  await Promise.all([reconcileAgent(parent, receipt.taskId, host), reconcileAgent(parent, receipt.taskId, host)]);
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
  await reconcileAgent(parent, receipt.taskId, host);
  await reconcileAgent(parent, receipt.taskId, host);
  const { view } = await child.load();
  assert.deepEqual(cancelled, []);
  assert.equal((await parent.load()).view.tasks[receipt.taskId]?.status, "running");
  assert.equal(view.turns[turnId]?.status, "running");
  assert.equal(view.deliveries.later?.status, "admitted");
  assert.equal(view.session.status, "open");
});

test("execution rules are shared by existing and future tree members while permission grants stay local", async () => {
  const parent = await fixture();
  const sessions = new Map<string, StoredRuntimeSession>([["parent", parent]]);
  const host: AgentTreeHost = {
    open: (id) => {
      const session = sessions.get(id);
      assert.ok(session);
      return session;
    },
    parentOf: async (id) => {
      if (id === "parent") return null;
      const link = (await parent.load()).view.childSessions[id];
      return link && "taskId" in link.owner ? { sessionId: "parent", taskId: link.owner.taskId } : null;
    },
    openChild: async (work) => {
      let child = sessions.get(work.childSessionId);
      if (!child) {
        child = new StoredRuntimeSession(work.childSessionId, new MemoryStore());
        sessions.set(work.childSessionId, child);
      }
      return child;
    },
    findChild: async (id) => sessions.get(id) ?? null,
    readForkHistory: async () => [],
    wake: async () => {},
    cancelTurn: async () => {},
  };
  const controller = new AgentTreeController<Record<string, unknown>>(host);
  try {
    const port = controller.tools({ sessionId: "parent", turnId: "turn", attemptEpoch: 1 }, parent);
    const spawn = async (callId: string, taskName: string) => {
      const input = (await parent.load()).view.calls[callId]!.input as { message: string };
      const receipt = await port.spawn({
        callId,
        taskName,
        message: input.message,
        forkTurns: "none",
        context: { runId: "turn", sessionId: "parent" },
      });
      await eventually(
        async () => (await sessions.get(receipt.childSessionId)?.load())?.view.session.status,
        (status) => status === "open",
      );
      return sessions.get(receipt.childSessionId)!;
    };
    const first = await spawn("spawn-call", "worker");
    const sibling = await spawn("spawn-call-2", "worker-2");
    const claim = await runSessionLoop(first, {
      resume() {},
      async prepare() {
        return { physical: { settingsRevision: 1 }, prepared: undefined };
      },
    });
    assert.ok(claim);
    const authority = { network: { enabled: true } };
    await first.transition({ at: new Date().toISOString(), commitId: "permission-call" }, () =>
      transition([
        {
          type: "model.requested",
          data: { modelRunId: "grant-model", owner: { turnId: claim.attempt.turnId }, settingsRevision: 1 },
        },
        { type: "model.started", data: { modelRunId: "grant-model", modelId: "model", attempt: 0 } },
        ...["session", "turn"].flatMap((scope, ordinal) => [
          {
            type: "call.requested" as const,
            data: {
              callId: scope,
              capability: { kind: "tool" as const, name: "request_permissions" },
              catalogRevision: "catalog",
              executionOwner: "runtime" as const,
              input: { permissions: authority },
              inputDigest: canonicalDigest({ permissions: authority }),
              ordinal,
              owner: { modelRunId: "grant-model" },
            },
          },
          {
            type: "interaction.opened" as const,
            data: {
              interactionId: scope,
              subject: { callId: scope },
              subjectRevision: 1,
              request: {
                kind: "permission-grant" as const,
                prompt: "Allow network?",
                options: [
                  { id: "accept", label: "Allow" },
                  { id: "decline", label: "Deny" },
                ],
              },
              permissionBinding: { authority, authorityDigest: canonicalDigest(authority), policyRevision: "policy" },
            },
          },
        ]),
        { type: "model.settled", data: { modelRunId: "grant-model", outcome: "completed" } },
      ]),
    );
    for (const scope of ["session", "turn"])
      await first.respondToInteraction(
        {
          interactionId: scope,
          subjectRevision: 1,
          idempotencyKey: scope,
          value: { optionId: "accept", data: { scope } },
        },
        { principal: { type: "user", id: "user" } },
      );
    for (const member of [parent, sibling]) {
      assert.deepEqual(await controller.readExecPolicyRules(member.sessionId), []);
      assert.deepEqual((await member.load()).view.permissionGrants, {});
    }
    const command = {
      command: "touch report.txt",
      sandbox_permissions: "require_escalated",
      prefix_rule: ["touch", "report.txt"],
    };
    const action = { toolName: "bash", input: command };
    const execAuthority = { toolName: "bash", permissionProfile: { type: "disabled" } };
    await first.transition({ at: new Date().toISOString(), commitId: "rule-call" }, () =>
      transition([
        {
          type: "model.requested",
          data: { modelRunId: "rule-model", owner: { turnId: claim.attempt.turnId }, settingsRevision: 1 },
        },
        { type: "model.started", data: { modelRunId: "rule-model", modelId: "model", attempt: 0 } },
        {
          type: "call.requested",
          data: {
            callId: "rule-call",
            capability: { kind: "tool", name: "bash" },
            catalogRevision: "catalog",
            executionOwner: "runtime",
            input: command,
            inputDigest: canonicalDigest(command),
            ordinal: 0,
            owner: { modelRunId: "rule-model" },
          },
        },
        {
          type: "interaction.opened",
          data: {
            interactionId: "rule-approval",
            subject: { callId: "rule-call" },
            subjectRevision: 1,
            request: {
              kind: "approval",
              prompt: "Allow touch?",
              proposedExecPolicyAmendment: { command: command.prefix_rule },
              options: [
                { id: "accept", label: "Allow" },
                { id: "decline", label: "Deny" },
                { id: "approve-execpolicy-amendment", label: "Allow rule" },
              ],
            },
            approvalBinding: {
              callId: "rule-call",
              inputDigest: canonicalDigest(command),
              actionDigest: canonicalDigest(action),
              authorityDigest: canonicalDigest(execAuthority),
              policyRevision: "policy",
            },
            approvalPlan: {
              version: "execution-plan-v4",
              sessionId: first.sessionId,
              turnId: claim.attempt.turnId,
              modelRunId: "rule-model",
              callId: "rule-call",
              tool: { name: "bash", catalogRevision: "catalog" },
              inputDigest: canonicalDigest(command),
              action,
              actionDigest: canonicalDigest(action),
              authority: execAuthority,
              authorityDigest: canonicalDigest(execAuthority),
              policyRevision: "policy",
              sandboxProfile: "workspace",
              workspaceGeneration: "workspace",
              hostCapabilityDigest: "capability",
              executionContractRevision: "contract",
              effectClass: "write",
              operationId: "rule-call",
              authorizationMode: "ask-for-approval",
              environment: { id: "cloud" },
            },
          },
        },
        { type: "model.settled", data: { modelRunId: "rule-model", outcome: "completed" } },
      ]),
    );
    await first.respondToInteraction(
      {
        interactionId: "rule-approval",
        subjectRevision: 1,
        idempotencyKey: "rule",
        value: { optionId: "approve-execpolicy-amendment" },
      },
      { principal: { type: "user", id: "user" } },
    );
    for (const member of [parent, sibling, await spawn("spawn-call-3", "worker-3")]) {
      assert.deepEqual(await controller.readExecPolicyRules(member.sessionId), [
        { rule: { prefix: command.prefix_rule, decision: "allow", bypassSandbox: true }, policyRevision: "policy" },
      ]);
      assert.deepEqual((await member.load()).view.permissionGrants, {});
      assert.deepEqual((await member.load()).view.approvalGrants, {});
      assert.deepEqual((await member.load()).view.interactions, {});
    }
    assert.deepEqual(await controller.readExecPolicyRules(first.sessionId), []);
    const unrelated = new StoredRuntimeSession("unrelated", new MemoryStore());
    sessions.set("unrelated", unrelated);
    await unrelated.transition({ at: new Date().toISOString(), commitId: "open" }, () =>
      transition([{ type: "session.started", data: {} }]),
    );
    assert.deepEqual(await controller.readExecPolicyRules("unrelated"), []);
  } finally {
    await controller.close();
  }
});

test(
  "Postgres discovers concurrent children on one open root stream before the child storage rows exist",
  { skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1", timeout: 8000 },
  async () => {
    const journal = new PostgresRuntimeSessionJournal();
    const rootId = randomUUID();
    const childId = randomUUID();
    const siblingId = randomUUID();
    const settings = {
      providerId: "provider",
      model: "model",
      reasoningEffort: "medium",
      authorizationMode: "ask-for-approval",
    } as const;
    const draining = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await journal.createSession({ sessionId: rootId, settings });
      const parent = await fixture("none", new StoredRuntimeSession(rootId, journal));
      await assert.rejects(delegatedTreeStream(randomUUID()), /not found/);
      const routes = createAgentsRoutes({
        runs: runsService,
        sessions: sessionsService,
        turnHost: createTurnHost(),
        drain: draining.signal,
      });
      const response = await routes.request("/" + rootId + "/agents/stream");
      assert.equal(response.status, 200);
      reader = response.body!.getReader();
      const next = async () => {
        const chunk = await reader!.read();
        assert.ok(chunk.value);
        const data = new TextDecoder()
          .decode(chunk.value)
          .split("\n")
          .find((line) => line.startsWith("data: "));
        return JSON.parse(data!.slice(6));
      };
      await parent.transition({ commitId: "spawn", at: new Date().toISOString() }, (view) =>
        SessionCommands.startTask(view, {
          callId: "spawn-call",
          taskId: "task",
          name: "worker",
          kind: "agent",
          child: { sessionId: childId, deliveryId: "assign", name: "worker" },
        }),
      );
      assert.deepEqual(await next(), {
        taskId: "task",
        name: "worker",
        frame: { childSessionId: childId, cursor: 0, status: "working", messages: [], interactionBindings: [] },
      });
      await parent.transition({ commitId: "spawn-sibling", at: new Date().toISOString() }, (view) =>
        SessionCommands.startTask(view, {
          callId: "spawn-call-2",
          taskId: "sibling-task",
          name: "sibling",
          kind: "agent",
          child: { sessionId: siblingId, deliveryId: "assign-sibling", name: "sibling" },
        }),
      );
      assert.partialDeepStrictEqual(await next(), {
        taskId: "sibling-task",
        frame: { childSessionId: siblingId, cursor: 0, status: "working" },
      });
      await journal.createSession({ sessionId: childId, settings });
      const child = new StoredRuntimeSession(childId, journal);
      await child.transition({ at: new Date().toISOString(), commitId: "start" }, () =>
        transition([{ type: "session.started", data: { parent: { sessionId: rootId, callId: "spawn-call" } } }]),
      );
      assert.partialDeepStrictEqual(await next(), {
        taskId: "task",
        frame: { childSessionId: childId, cursor: 1, status: "working" },
      });
      const startedAt = new Date().toISOString();
      await child.transition({ at: startedAt, commitId: "sample" }, () =>
        transition([
          {
            type: "delivery.admitted",
            data: { deliveryId: "assign", principal: { type: "agent", id: rootId }, source: { channel: "delegation" } },
          },
          { type: "turn.started", data: { cause: { deliveryId: "assign" }, follows: null, turnId: "child-turn" } },
          { type: "delivery.consumed", data: { deliveryId: "assign", turnId: "child-turn", parts: [] } },
          {
            type: "model.requested",
            data: { modelRunId: "child-model", owner: { turnId: "child-turn" }, settingsRevision: 1 },
          },
          { type: "model.started", data: { attempt: 0, modelId: "model", modelRunId: "child-model" } },
        ]),
      );
      const { frame } = await next();
      assert.partialDeepStrictEqual(frame.messages.at(-1), {
        role: "assistant",
        metadata: {
          runId: "child-turn",
          providerId: settings.providerId,
          model: settings.model,
          status: "streaming",
          startedAt,
        },
      });
      draining.abort();
      assert.equal((await reader.read()).done, true);
    } finally {
      await reader?.cancel();
      await getSql()`DELETE FROM sessions WHERE id IN (${rootId}, ${childId}, ${siblingId})`;
      await closeSql();
    }
  },
);
