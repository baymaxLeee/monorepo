import assert from "node:assert/strict";
import { test } from "node:test";

import { MockLanguageModelV4 } from "ai/test";

import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeContextCheckpointRecord,
  type RuntimeSessionStore,
  type RuntimeSessionSettings,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type CreateRuntimeSessionInput,
  type RuntimeSessionProjection,
} from "../../execution/journal.js";
import type { ExecutionPlane, ToolPlan } from "../../execution/orchestrator.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { runTrackedPolicyReview, RuntimeContextChangeExecution } from "../context-execution.js";
import { SessionExecution } from "../execution.js";
import { StoredRuntimeSession } from "../journal-session.js";
import { fact, transition } from "../machine/commit.js";
import { canonicalApprovalRequest } from "../machine/responses.js";
import { admitAndReceive, completeTurn } from "../machine/transitions.js";
import { decideSessionAction } from "./decision.js";
import { bootQueuedOwner } from "./owner-boot.js";
import type { SessionHostPorts } from "./ports.js";
import { createSessionProgram } from "./program.js";

class MemoryJournal implements RuntimeSessionStore<SessionView> {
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
    if (expectedPosition !== this.view.position) {
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, this.view.position);
    }
    this.commits.set(commit.commitId, commit.digest);
    this.lines.push(commit.line);
    foldLine(this.view, commit.line, this.view.position);
    this.committed.dispatchEvent(new Event("commit"));
    return { type: "committed", projection: await this.load(sessionId) };
  }

  createSession(_input: CreateRuntimeSessionInput): void {}
  appendSettings(_sessionId: string, revision: number, _settings: RuntimeSessionSettings): number {
    return revision + 1;
  }
  appendWithTurnAttempt(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _attempt: RuntimeTurnAttemptRecord,
  ) {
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
  appendForTurnAttempt(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
  appendAfterTurnAttemptInterruption(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
  appendWithContextCheckpoint(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _checkpoint: RuntimeContextCheckpointRecord,
  ) {
    return this.append(sessionId, position, commit);
  }
}

function execution(session: StoredRuntimeSession, turnAttemptEpoch = 1, workspaceGeneration = "workspace-1") {
  return new SessionExecution(
    session.forTurnAttempt("turn-1", turnAttemptEpoch),
    "turn-1",
    turnAttemptEpoch,
    "catalog",
    "policy",
    "workspace-write",
    workspaceGeneration,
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
      permissions: { profileId: "workspace-write", enforcement: "managed", authorizationMode: "ask-for-approval" },
    },
  );
}

type ProgramTestHost = Omit<SessionHostPorts, "executionPlane" | "executionHost" | "bindExecution"> & {
  bindExecution(
    turnId: string,
    view: Readonly<SessionView>,
    callId?: string,
  ): Promise<{ readonly execution: SessionExecution }>;
  planSyntheticCall(callId: string, scope: Parameters<SessionHostPorts["modelTransport"]>[1]): Promise<ToolPlan>;
  reconcileSyntheticEffect(
    effect: SessionView["effects"][string],
    scope: Parameters<SessionHostPorts["modelTransport"]>[1],
  ): Promise<{ callId: string; outcome: "completed" | "failed" | "interrupted" | "unknown"; [key: string]: unknown }>;
};

/** Program tests isolate loop scheduling from the real execution policy planner. */
function programTestHost(host: ProgramTestHost): SessionHostPorts {
  const executionPlane: Pick<ExecutionPlane, "execute" | "dispatchClient" | "reconcile"> = {
    async execute(callIds, turnId, scope, _executionHost, dependencies) {
      const plans = await Promise.all(callIds.map((callId) => host.planSyntheticCall(callId, scope)));
      const approvals: ToolPlan[] = [];
      const ready: Array<{ execution: SessionExecution; plan: ToolPlan; input: any }> = [];
      const prepare = async (plan: ToolPlan) => {
        const active = await dependencies.bindExecution(turnId, scope.view, plan.execution.callId);
        const ordinal =
          Object.values(scope.view.attempts).filter((attempt) => attempt.callId === plan.execution.callId).length + 1;
        const input = {
          ...plan.execution,
          attemptId: active.attemptId(plan.execution.callId, ordinal),
          effectId: active.effectId(plan.execution.callId, ordinal),
        };
        await active.planCallExecution({ ...input, decision: plan.decision });
        return { execution: active, plan, input };
      };
      for (const plan of plans) {
        if (plan.decision.type === "approval" && !scope.view.interactions[plan.decision.interactionId]) {
          approvals.push(plan);
          continue;
        }
        const prepared = await prepare(plan);
        if ((await dependencies.loadView()).attempts[prepared.input.attemptId]?.status === "running") {
          ready.push(prepared);
        }
      }
      const run = async ({ execution: active, plan, input }: (typeof ready)[number]) => {
        const claim = await active.claimCallEffect({ ...input, effectInput: plan.effectInput });
        if (claim.type !== "claimed") return;
        const permit = await active.permitCallExecution(input);
        await active.dispatchCallEffect(input, {
          hostExecutionId: `test:${input.effectId}`,
          hostIncarnation: "program-test",
          hostCapabilityDigest: permit.hostCapabilityDigest,
        });
        const result = await plan.execute(permit, scope.signal, async () => undefined);
        await active.settleCallExecution({ ...result, attemptId: input.attemptId, effectId: input.effectId });
      };
      if (ready.every(({ plan }) => plan.concurrency === "shared")) await Promise.all(ready.map(run));
      else for (const item of ready) await run(item);
      if (!approvals.length) return "progressed" as const;
      for (const approval of approvals) await prepare(approval);
      return "progressed" as const;
    },
    async dispatchClient(callIds, turnId, scope, _executionHost, dependencies) {
      for (const callId of callIds) {
        const active = await dependencies.bindExecution(turnId, scope.view, callId);
        const plan = await host.planSyntheticCall(callId, scope);
        const ordinal = Object.values(scope.view.attempts).filter((attempt) => attempt.callId === callId).length + 1;
        const input = {
          ...plan.execution,
          attemptId: active.attemptId(callId, ordinal),
          effectId: active.effectId(callId, ordinal),
        };
        await active.admitClientExecution({ ...input, effectInput: plan.effectInput });
      }
    },
    async reconcile(effect, scope, _executionHost, active) {
      const result = await host.reconcileSyntheticEffect(effect, scope);
      await active.settleCallExecution({ ...result, attemptId: effect.attemptId, effectId: effect.effectId } as never);
      return "settled" as const;
    },
  };
  return {
    ...host,
    bindExecution: async (turnId, view, callId) => {
      const { execution } = await host.bindExecution(turnId, view, callId);
      return {
        catalogRevision: execution.catalogRevision,
        policyRevision: execution.policyRevision,
        sandboxProfile: execution.sandboxProfile,
        workspaceGeneration: execution.workspaceGeneration,
        authorizationMode: execution.authorizationMode,
        environment: execution.environment,
      };
    },
    executionPlane: executionPlane as ExecutionPlane,
    executionHost: {
      resolveCall: async () => {
        throw new Error("Program test executor owns the synthetic plan");
      },
      inspectEffect: async () => ({ state: "unknown", reason: { code: "TEST", message: "test" } }),
    },
  };
}

test("the owner reports a failed provider settlement as the physical Turn outcome", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  const error = { code: "PROVIDER_ERROR", message: "provider unavailable" };
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "failed-run" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
      fact("model.requested", { modelRunId: "m", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "m" }),
      fact("model.settled", { modelRunId: "m", outcome: "failed", error }),
    ]),
  );
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected host operation");
  };
  const program = createSessionProgram(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    programTestHost({
      bindExecution: async () => ({ execution: execution(session) }),
      modelTransport: unexpected,
      planSyntheticCall: unexpected,
      reconcileSyntheticEffect: unexpected,
    }),
  );
  assert.deepEqual(await program.run(), { status: "failed", error });
  assert.equal((await session.load()).view.turns["turn-1"]?.outcome, "failed");
});

test("first user delivery gives the Session a durable title before any model or tool runs", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "first" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn-1",
      delivery: {
        deliveryId: "first",
        principal: { type: "user", id: "user" },
        parts: [{ kind: "text", text: " 测试  所有工具 " }],
      },
    }),
  );
  assert.deepEqual((await session.load()).view.session.title, { text: "测试 所有工具", turnId: "turn-1" });
});

test("Kernel completion selects the final reply from the last main ModelRun", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "ready" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
      fact("model.requested", {
        modelRunId: "turn-1:model:0",
        owner: { turnId: "turn-1" },
        settingsRevision: 1,
      }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "turn-1:model:0" }),
      fact("content.completed", {
        modelRunId: "turn-1:model:0",
        partId: "early",
        kind: "text",
        phase: "reply",
        value: "Working",
        ordinal: 0,
      }),
      fact("model.settled", { modelRunId: "turn-1:model:0", outcome: "completed" }),
      fact("model.requested", { modelRunId: "turn-1:model:1", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "turn-1:model:1" }),
      fact("content.completed", {
        modelRunId: "turn-1:model:1",
        partId: "final",
        kind: "text",
        phase: "reply",
        value: "Done",
        ordinal: 0,
      }),
      fact("model.settled", { modelRunId: "turn-1:model:1", outcome: "completed" }),
    ]),
  );
  const host = programTestHost({
    async bindExecution() {
      return { execution: execution(session) };
    },
    async modelTransport() {
      throw new Error("main model must already be complete");
    },
    async planSyntheticCall() {
      throw new Error("no Calls are pending");
    },
    async reconcileSyntheticEffect(effect) {
      return { callId: effect.callId, outcome: "unknown" };
    },
  });

  const result = await createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host).run();

  assert.equal(result.status, "completed");
  const view = (await session.load()).view;
  assert.deepEqual(view.turns["turn-1"]?.reply, ["final"]);
  assert.equal(view.turns["turn-1"]?.status, "settled");
});

test("ask_user admits its Response and CallResult atomically without a client Attempt or Effect", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn-1" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn-1" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn-1", parts: [] }),
    ]),
  );
  const initial = execution(session);
  await initial.beginModelRun({
    at: "2026-12-02T00:00:01.000Z",
    modelId: "model",
    settingsRevision: 1,
    stepNumber: 0,
  });
  const call = {
    callId: "ask-1",
    executionOwner: "client" as const,
    input: {
      questions: [
        {
          id: "name",
          header: "Name",
          question: "Which name should I use?",
          options: [{ label: "Ada", description: "Use Ada as the name." }],
        },
      ],
    },
    name: "ask_user",
    ordinal: 0,
  };
  await initial.recordModelRun({
    at: "2026-12-02T00:00:02.000Z",
    finishReason: "tool-calls",
    outcome: "completed",
    parts: [
      {
        type: "call",
        call,
        interaction: {
          call,
          interactionId: "interaction-1",
          request: { kind: "question", prompt: "Answer the requested questions." },
          subjectRevision: 1,
        },
      },
      { type: "call", call: { callId: "sibling", name: "bash", input: {}, ordinal: 1 } },
    ],
    stepNumber: 0,
  });

  let binding = initial;
  let modelClaims = 0;
  let modelInvocations = 0;
  let publishedPosition = -1;
  const host = programTestHost({
    async publishedThrough(position) {
      publishedPosition = position;
    },
    async bindExecution() {
      return { execution: binding };
    },
    async planSyntheticCall(callId) {
      assert.equal(callId, call.callId);
      return {
        execution: {
          callId,
          action: call.input,
          authority: { toolName: call.name, input: call.input },
          effectClass: "read",
          operationId: callId,
          policy: "client-dispatch",
        },
        decision: { type: "allow", policy: "client-dispatch" },
        effectInput: { toolName: call.name, input: call.input },
        concurrency: "exclusive",
        async execute() {
          throw new Error("client Call must not execute in the Host");
        },
      };
    },
    async modelTransport(action) {
      modelInvocations += 1;
      assert.equal(
        publishedPosition,
        (await session.load()).position,
        "the committed prefix must publish before model IO",
      );
      return {
        context: {
          loadCheckpoint: () => null,
          model: new MockLanguageModelV4(),
          limits: { contextWindow: 12000, maxOutputTokens: 1000 },
          generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
        },
        modelId: "model",
        settingsRevision: 1,
        async claim() {
          modelClaims += 1;
        },
        async invoke(messages) {
          assert.equal(
            messages.filter(
              (message) =>
                message.role === "user" && JSON.stringify(message.content).includes("skip the pending command"),
            ).length,
            1,
          );
          const answer = messages.find((message) => message.role === "tool")?.content[0];
          assert.equal(answer?.type, "tool-result");
          assert.deepEqual(answer.output, {
            type: "text",
            value: JSON.stringify({ answers: { name: { answers: ["Ada"] } } }),
          });
          return {
            stepNumber: action.type === "invoke-model" ? action.stepNumber : 1,
            finishReason: "stop",
            outcome: "completed",
          };
        },
      };
    },
    async reconcileSyntheticEffect(effect) {
      return { callId: effect.callId, outcome: "unknown" };
    },
  });
  const driver = createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host);

  const waiting = await driver.next();
  assert.equal(waiting.action.type, "wait-interaction");
  let attachedWaits = 0;
  const attachedOrder: string[] = [];
  const retained = createSessionProgram(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    {
      ...host,
      workspaceAttached: true,
      async persistAttachedBoundary(scope) {
        attachedOrder.push("boundary");
        attachedWaits += 1;
        assert.equal(scope.action.type, "wait-interaction");
      },
      attachedWaitStarted() {
        attachedOrder.push("started");
      },
      async waitAfter() {
        attachedOrder.push("wait");
      },
    },
  );
  assert.equal((await retained.next()).type, "recheck");
  assert.equal(attachedWaits, 1);
  assert.deepEqual(attachedOrder, ["boundary", "started", "wait"]);
  let view = (await session.load()).view;
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(Object.keys(view.effects).length, 0);

  await session.respondToInteraction(
    {
      idempotencyKey: "answer-1",
      interactionId: "interaction-1",
      subjectRevision: 1,
      value: { data: { answers: { name: { answers: ["Ada"] } } } },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    "2026-12-02T00:00:03.000Z",
  );

  await session.transition({ at: "2026-12-02T00:00:04.000Z", commitId: "follow-up" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "follow-up",
        source: { turnInput: "follow-up", targetTurnId: "turn-1" },
        parts: [{ kind: "text", text: "skip the pending command" }],
      }),
    ]),
  );
  const reopened = new StoredRuntimeSession("session", journal);
  binding = execution(reopened, 2);
  const recovered = createSessionProgram(reopened, { turnId: "turn-1", attemptEpoch: 2 }, host);
  assert.deepEqual((await recovered.next()).action, {
    type: "apply-steering",
    turnId: "turn-1",
    deliveryIds: ["follow-up"],
    callIds: ["sibling"],
    interactionIds: [],
  });
  assert.equal((await reopened.load()).view.calls.sibling?.status, "settled");
  const resumed = await recovered.next();
  assert.equal(resumed.action.type, "invoke-model");
  assert.equal(modelClaims, 1);
  assert.equal(modelInvocations, 1);
  view = (await session.load()).view;
  assert.equal(view.calls[call.callId]?.outcome, "completed");
  assert.deepEqual(view.calls[call.callId]?.output, {
    ok: true,
    status: "completed",
    data: { answers: { name: { answers: ["Ada"] } } },
  });
  assert.deepEqual(view.calls[call.callId]?.modelOutput, {
    type: "text",
    value: JSON.stringify({ answers: { name: { answers: ["Ada"] } } }),
  });
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(Object.keys(view.effects).length, 0);
  assert.equal(view.modelRuns["turn-1:model:1"]?.outcome, "completed");
});

test("late task mail waits for a new input, then joins its Turn without owning a physical attempt", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  const at = "2026-12-02T00:00:00.000Z";
  await session.transition({ at, commitId: "mail" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", {
        deliveryId: "mail",
        source: { taskId: "worker", callId: "spawn" },
        parts: [{ kind: "text", text: "result" }],
      }),
    ]),
  );
  const owner = { ownerToken: "owner", settingsRevision: 1, workspaceGeneration: "ws" };
  assert.equal(await bootQueuedOwner(session, () => assert.fail("mail started a Turn")), null);
  await session.transition({ at, commitId: "input" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "input",
        source: { channel: "chat" },
        parts: [{ kind: "text", text: "continue" }],
      }),
    ]),
  );
  const claim = await bootQueuedOwner(session, () => owner);
  assert.ok(claim);
  const { turnId } = claim.attempt;
  assert.deepEqual(claim.projection.view.turns[turnId]?.cause, { deliveryId: "input" });
  const next = decideSessionAction(claim.projection.view);
  assert.deepEqual(next, { type: "receive-task-messages", turnId, deliveryIds: ["mail"] });
});

test("structured agent mail can wake a child that raced into idle", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "agent-mail" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", {
        deliveryId: "agent-mail",
        source: {
          agentMessage: {
            callId: "send-call",
            sender: "parent",
            taskId: "task",
            taskName: "worker",
          },
        },
        parts: [{ kind: "text", text: "status request" }],
      }),
    ]),
  );
  const claim = await bootQueuedOwner(session, () => ({
    ownerToken: "owner",
    settingsRevision: 1,
    workspaceGeneration: "workspace",
  }));
  assert.ok(claim);
  assert.deepEqual(claim.projection.view.turns[claim.attempt.turnId]?.cause, { deliveryId: "agent-mail" });
  assert.equal(claim.projection.view.deliveries["agent-mail"]?.status, "consumed");
});

test("child mail waits for real root input and then joins that Turn", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  const at = "2026-12-02T00:00:00.000Z";
  await session.transition({ at, commitId: "child-mail" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", {
        deliveryId: "child-mail",
        source: {
          agentMessage: {
            callId: "send-call",
            sender: "child",
            taskId: "task",
            taskName: "worker",
          },
        },
        parts: [{ kind: "text", text: "Need a decision." }],
      }),
    ]),
  );

  assert.equal(await bootQueuedOwner(session, () => assert.fail("child mail started a root Turn")), null);
  await session.transition({ at, commitId: "user-input" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "user-input",
        source: { channel: "chat" },
        parts: [{ kind: "text", text: "Continue after the child report." }],
      }),
    ]),
  );
  const claim = await bootQueuedOwner(session, () => ({
    ownerToken: "root-owner",
    settingsRevision: 1,
    workspaceGeneration: "workspace",
  }));
  assert.ok(claim);
  assert.deepEqual(claim.projection.view.turns[claim.attempt.turnId]?.cause, { deliveryId: "user-input" });
  assert.deepEqual(decideSessionAction(claim.projection.view), {
    type: "receive-task-messages",
    turnId: claim.attempt.turnId,
    deliveryIds: ["child-mail"],
  });
});

test("driver stops after completing its Turn and leaves an ordinary queued delivery untouched", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "ready" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
      fact("model.requested", {
        modelRunId: "turn-1:model:0",
        owner: { turnId: "turn-1" },
        settingsRevision: 1,
      }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "turn-1:model:0" }),
      fact("model.settled", { finishReason: "stop", modelRunId: "turn-1:model:0", outcome: "completed" }),
      fact("delivery.admitted", {
        deliveryId: "queued-delivery",
        principal: { id: "user", type: "user" },
        source: { channel: "test" },
      }),
    ]),
  );
  let hostCalls = 0;
  const host = programTestHost({
    async bindExecution() {
      hostCalls += 1;
      return { execution: execution(session) };
    },
    async planSyntheticCall() {
      throw new Error("no Call is expected");
    },
    async modelTransport() {
      hostCalls += 1;
      throw new Error("queued next Turn must not run in this physical attempt");
    },
    async reconcileSyntheticEffect() {
      throw new Error("no Effect is expected");
    },
  });

  const result = await createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host).run();
  assert.equal(result.status, "completed");
  let view = (await session.load()).view;
  assert.equal(view.turns["turn-1"]?.outcome, "completed");
  assert.equal(view.deliveries["queued-delivery"]?.status, "admitted");
  assert.equal(Object.keys(view.turns).length, 1);
  assert.equal(hostCalls, 0);

  const boot = () =>
    bootQueuedOwner(session, () => ({
      ownerToken: "replacement",
      settingsRevision: 1,
      workspaceGeneration: "ws",
    }));
  const claims = (await Promise.all([boot(), boot()])).filter((claim) => claim !== null);
  assert.equal(claims.length, 1);
  const turnId = claims[0]!.attempt.turnId;
  assert.match(turnId, /^[0-9a-f]{32}$/);
  view = (await session.load()).view;
  assert.equal(view.turns[turnId]?.status, "running");
  assert.equal(view.deliveries["queued-delivery"]?.turnId, turnId);
});

test("context compaction claims a durable boundary after its ModelRun starts and before provider invocation", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn-1" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
    ]),
  );
  const context = new RuntimeContextChangeExecution(session.forTurnAttempt("turn-1", 1), "context-1", "turn-1", {
    kind: "compaction",
    triggerInputTokens: () => 42_000,
  });
  let claimed = false;
  await context.runModel({
    modelId: "model",
    settingsRevision: 1,
    claim: async (modelRunId) => {
      const view = (await session.load()).view;
      assert.equal(modelRunId, "context-1:model:0");
      assert.equal(view.contextChanges["context-1"]?.status, "running");
      assert.equal(view.modelRuns[modelRunId]?.status, "running");
      claimed = true;
    },
    invoke: async () => {
      assert.equal(claimed, true);
      return {
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 5,
          reasoningTokens: 0,
          totalTokens: 120,
        },
      };
    },
  });
  const view = (await session.load()).view;
  assert.equal(view.contextChanges["context-1"]?.status, "running");
  assert.equal(view.contextChanges["context-1"]?.trigger?.inputTokens, 42_000);
  assert.equal(view.modelRuns["context-1:model:0"]?.status, "settled");
  assert.deepEqual(view.modelRuns["context-1:model:0"]?.owner, { changeId: "context-1" });
  assert.equal(view.modelRuns["context-1:model:0"]?.usage?.inputTokens, 100);
});

test("policy review settles its ContextChange with its completed ModelRun", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn-1" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
    ]),
  );
  let claimedId = "";
  await runTrackedPolicyReview(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    {
      request: {
        toolCallId: "bash-1",
        category: "dangerous-command",
        reason: "The command requires a policy review.",
        action: { toolName: "bash", action: { command: "git status" }, authority: {}, policyRevision: "policy" },
        messages: [],
      },
      modelId: "reviewer",
      settingsRevision: 1,
      claim: async (modelRunId) => {
        claimedId = modelRunId;
      },
      invoke: async () => ({
        usage: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 24 },
      }),
    },
  );

  const view = (await session.load()).view;
  assert.match(claimedId, /^policy-review_[0-9a-f]{64}:model:0$/);
  assert.equal(view.modelRuns[claimedId]?.outcome, "completed");
  assert.equal(view.modelRuns[claimedId]?.usage?.inputTokens, 20);
  assert.equal(view.contextChanges[claimedId.slice(0, -":model:0".length)]?.outcome, "completed");
  assert.doesNotThrow(() => completeTurn(view, "turn-1"));
});

test("context compaction restores its ModelRun ordinal and interrupts an orphan before resampling", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "orphan" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
      fact("context.started", {
        changeId: "context-1",
        kind: "compaction",
        trigger: { inputTokens: 40_000 },
        turnId: "turn-1",
      }),
      fact("model.requested", {
        modelRunId: "context-1:model:0",
        owner: { changeId: "context-1" },
        settingsRevision: 1,
      }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "context-1:model:0" }),
    ]),
  );

  let claimedId = "";
  await new RuntimeContextChangeExecution(session.forTurnAttempt("turn-1", 2), "context-1", "turn-1", {
    kind: "compaction",
    triggerInputTokens: () => 41_000,
  }).runModel({
    modelId: "model",
    settingsRevision: 1,
    claim: async (modelRunId) => {
      claimedId = modelRunId;
      const { view } = await session.load();
      assert.equal(view.modelRuns["context-1:model:0"]?.outcome, "interrupted");
      assert.equal(view.modelRuns[modelRunId]?.status, "running");
    },
    invoke: async () => ({
      usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 12 },
    }),
  });

  assert.equal(claimedId, "context-1:model:1");
  const { view } = await session.load();
  assert.equal(view.modelRuns["context-1:model:1"]?.outcome, "completed");
});

test("typed provider overflow compacts once and retries the same logical ModelRun", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "history" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "history" }, follows: null, turnId: "old-turn" }),
      fact("model.requested", { modelRunId: "old-model", owner: { turnId: "old-turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "old-model" }),
      fact("content.completed", {
        modelRunId: "old-model",
        partId: "old-text",
        kind: "text",
        phase: "reply",
        value: "old context that can be compacted ".repeat(100),
        ordinal: 0,
      }),
      fact("model.settled", { modelRunId: "old-model", outcome: "completed", finishReason: "stop" }),
      fact("turn.settled", { turnId: "old-turn", outcome: "completed", reply: ["old-text"] }),
      fact("turn.started", { cause: { policy: "test" }, follows: "old-turn", turnId: "turn-1" }),
    ]),
  );
  const compactor = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "summary" });
          controller.enqueue({ type: "text-delta", id: "summary", delta: "durable compacted context" });
          controller.enqueue({ type: "text-end", id: "summary" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  });
  let invocations = 0;
  const host = programTestHost({
    bindExecution: async () => ({ execution: execution(session) }),
    async modelTransport(action) {
      return {
        context: {
          loadCheckpoint: () => null,
          model: compactor,
          limits: { contextWindow: 12_000, maxOutputTokens: 1_000 },
          generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
        },
        settingsRevision: 1,
        modelId: "model",
        async claim() {},
        async invoke(messages) {
          invocations++;
          if (invocations === 1) throw { code: "context_length_exceeded" };
          assert.match(JSON.stringify(messages), /durable compacted context/);
          return {
            stepNumber: action.type === "resume-model" ? 0 : action.stepNumber,
            outcome: "completed",
            finishReason: "stop",
          };
        },
      };
    },
    planSyntheticCall: async () => {
      throw new Error("unexpected Call");
    },
    reconcileSyntheticEffect: async () => {
      throw new Error("unexpected Effect");
    },
  });

  const step = await createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host).next();
  assert.equal(step.action.type, "invoke-model");
  assert.equal(invocations, 2);
  const view = (await session.load()).view;
  assert.equal(view.modelRuns["turn-1:model:0"]?.outcome, "completed");
  assert.equal(
    Object.values(view.contextChanges).some((change) => change.outcome === "completed"),
    true,
  );
});

test("approval keeps the attached workspace and resumes once on the same physical owner", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: new Date().toISOString(), commitId: "open" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn-1" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn-1", parts: [] }),
    ]),
  );
  const writer = execution(session);
  await writer.beginModelRun({ modelId: "model", settingsRevision: 1, stepNumber: 0 });
  await writer.recordModelRun({
    finishReason: "tool-calls",
    outcome: "completed",
    stepNumber: 0,
    parts: ["bash", "write_file"].map((name, ordinal) => ({
      type: "call",
      call: { callId: name, name, input: {}, ordinal },
    })),
  });
  const invoked: string[] = [];
  let generation = "before-write";
  const host = programTestHost({
    async bindExecution() {
      return { execution: execution(session, epoch, generation) };
    },
    async modelTransport() {
      throw new Error("unexpected model");
    },
    async reconcileSyntheticEffect() {
      throw new Error("unexpected reconciliation");
    },
    async planSyntheticCall(callId) {
      return {
        execution: {
          callId,
          action: {},
          authority: {},
          effectClass: "write",
          operationId: callId,
          policy: "policy",
        },
        decision:
          callId === "bash"
            ? {
                type: "approval",
                interactionId: "approval",
                subjectRevision: 1,
                request: canonicalApprovalRequest("Run Bash?"),
              }
            : { type: "allow", policy: "write" },
        effectInput: {},
        concurrency: "exclusive",
        async execute() {
          invoked.push(callId);
          if (callId === "write_file") generation = "published-write";
          return { callId, outcome: "completed", output: "ok", modelOutput: { type: "text", value: "ok" } };
        },
      };
    },
  });
  const epoch = 1;
  const owner = () => createSessionProgram(session, { turnId: "turn-1", attemptEpoch: epoch }, host);
  const parked = await owner().next();
  assert.equal((await session.load()).view.interactions.approval?.approvalPlan?.workspaceGeneration, "published-write");
  assert.equal(parked.type, "progressed");
  assert.deepEqual(invoked, ["write_file"]);
  // The original physical owner waits for the durable response instead of
  // releasing the workspace and manufacturing a replacement attempt.
  const retained = createSessionProgram(
    session,
    { turnId: "turn-1", attemptEpoch: epoch },
    {
      ...host,
      workspaceAttached: true,
      async persistAttachedBoundary(scope) {
        assert.equal(scope.action.type, "wait-interaction");
      },
      async waitAfter() {},
    },
  );
  assert.equal((await retained.next()).type, "recheck");
  await session.respondToInteraction(
    { idempotencyKey: "accept", interactionId: "approval", subjectRevision: 1, value: { optionId: "accept" } },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
  );
  await retained.next();
  assert.deepEqual(invoked, ["write_file", "bash"]);
  assert.equal((await session.load()).view.calls.bash?.outcome, "completed");
});

test("a fast shared Call settles durably before its slow peer finishes", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "open" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
    ]),
  );
  const writer = execution(session);
  await writer.beginModelRun({ modelId: "model", settingsRevision: 1, stepNumber: 0 });
  await writer.recordModelRun({
    finishReason: "tool-calls",
    outcome: "completed",
    stepNumber: 0,
    parts: ["slow", "fast"].map((callId, ordinal) => ({
      type: "call",
      call: { callId, name: "read_file", input: {}, ordinal },
    })),
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fast!: () => void;
  const returned = new Promise<void>((resolve) => {
    fast = resolve;
  });
  const driver = createSessionProgram(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    programTestHost({
      async bindExecution() {
        return { execution: writer };
      },
      async modelTransport() {
        throw new Error("unexpected model invocation");
      },
      async reconcileSyntheticEffect() {
        throw new Error("unexpected reconciliation");
      },
      async planSyntheticCall(callId) {
        return {
          execution: { callId, action: {}, authority: {}, effectClass: "read", operationId: callId, policy: "policy" },
          decision: { type: "allow", policy: "read" },
          effectInput: {},
          concurrency: "shared",
          async execute() {
            if (callId === "slow") await gate;
            else fast();
            return { callId, outcome: "completed", output: callId, modelOutput: { type: "text", value: callId } };
          },
        };
      },
    }),
  );
  const step = driver.next();
  try {
    await returned;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const { view } = await session.load();
    assert.equal(view.calls.fast?.status, "settled");
    assert.equal(view.calls.slow?.status, "running");
  } finally {
    release();
    await step;
  }
});

test("restarting the Program at every length boundary preserves the prompt and the three-continuation budget", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: new Date().toISOString(), commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { turnId: "turn-1", cause: { policy: "test" }, follows: null }),
    ]),
  );
  const sampled: string[] = [];
  const host = programTestHost({
    bindExecution: async () => ({ execution: execution(session) }),
    async modelTransport(action) {
      if (action.type === "resume-model") throw new Error("unexpected open sample");
      return {
        context: {
          loadCheckpoint: () => null,
          model: new MockLanguageModelV4(),
          limits: { contextWindow: 12000, maxOutputTokens: 1000 },
          generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
        },
        settingsRevision: 1,
        modelId: "model",
        async claim(id) {
          assert.equal((await session.load()).view.modelRuns[id]?.status, "running");
        },
        async invoke(messages) {
          sampled.push(JSON.stringify(messages.at(-1)?.content ?? ""));
          return { stepNumber: action.stepNumber, outcome: "completed", finishReason: "length" };
        },
      };
    },
    planSyntheticCall: async () => {
      throw new Error("unexpected Call");
    },
    reconcileSyntheticEffect: async () => {
      throw new Error("unexpected Effect");
    },
  });
  for (let index = 0; index < 4; index++)
    await createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host).next();
  assert.equal(
    (await createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host).run()).status,
    "completed",
  );
  assert.deepEqual(
    Object.values((await session.load()).view.modelRuns).map((run) => run.continuation?.ordinal),
    [undefined, 1, 2, 3],
  );
  assert.equal(sampled.filter((text) => text.includes("previous response reached the output length limit")).length, 3);
});

test("an attached owner waits on child journal activity and integrates its explicit report before completing", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: new Date().toISOString(), commitId: "spawn" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { turnId: "turn-1", cause: { policy: "test" }, follows: null }),
      fact("model.requested", { modelRunId: "spawn-model", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
      fact("model.started", { modelRunId: "spawn-model", modelId: "model", attempt: 0 }),
      fact("call.requested", {
        callId: "spawn",
        capability: { kind: "tool", name: "spawn_agent" },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input: {},
        inputDigest: canonicalDigest({}),
        ordinal: 0,
        owner: { modelRunId: "spawn-model" },
      }),
      fact("task.started", { taskId: "child-task", kind: "agent", name: "child", startedBy: { callId: "spawn" } }),
      fact("call.settled", {
        callId: "spawn",
        outcome: "completed",
        output: { taskId: "child-task" },
        modelOutput: { type: "json", value: { taskId: "child-task" } },
      }),
      fact("model.settled", { modelRunId: "spawn-model", outcome: "completed" }),
      fact("model.requested", { modelRunId: "premature-final", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
      fact("model.started", { modelRunId: "premature-final", modelId: "model", attempt: 0 }),
      fact("model.settled", { modelRunId: "premature-final", outcome: "completed" }),
    ]),
  );
  let waiting!: () => void;
  const attached = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  let modelCalls = 0;
  const host = programTestHost({
    workspaceAttached: false,
    bindExecution: async () => ({ execution: execution(session) }),
    persistAttachedBoundary: async (scope) => {
      assert.equal(scope.action.type, "wait-tasks");
    },
    attachedWaitStarted: waiting,
    waitAfter: async (position, signal) => {
      const stop = new AbortController();
      await session.observeJournal(position, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, () =>
        stop.abort(),
      );
    },
    modelTransport: async (action) => ({
      context: {
        loadCheckpoint: () => null,
        model: new MockLanguageModelV4(),
        limits: { contextWindow: 12000, maxOutputTokens: 1000 },
        generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
      },
      settingsRevision: 1,
      modelId: "model",
      claim: async () => {},
      invoke: async (messages) => {
        assert.match(JSON.stringify(messages), /verified result from child/);
        modelCalls++;
        return {
          stepNumber: action.type === "resume-model" ? 0 : action.stepNumber,
          outcome: "completed",
          finishReason: "stop",
        };
      },
    }),
    planSyntheticCall: async () => {
      throw new Error("unexpected tool call");
    },
    reconcileSyntheticEffect: async () => {
      throw new Error("unexpected effect");
    },
  });
  const program = createSessionProgram(session, { turnId: "turn-1", attemptEpoch: 1 }, host);
  let ended = false;
  const running = program.run().then((outcome) => {
    ended = true;
    return outcome;
  });
  await attached;
  assert.equal(ended, false);
  assert.equal((await session.load()).view.turns["turn-1"]?.status, "running");
  await session.transition({ at: new Date().toISOString(), commitId: "child-report" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "mail",
        source: { agentMessage: { sender: "child", taskId: "child-task", taskName: "child", callId: "send" } },
        parts: [{ kind: "text", text: "verified result from child" }],
      }),
      fact("task.idled", { taskId: "child-task", outcome: "completed" }),
    ]),
  );
  assert.deepEqual(await running, { status: "completed" });
  assert.equal(modelCalls, 1);
  assert.equal((await session.load()).view.deliveries.mail?.outcome, "handled");
});
