import assert from "node:assert/strict";
import { test } from "node:test";

import { fact, transition } from "../../harness/session-machine/commit.js";
import { canonicalApprovalRequest } from "../../harness/session-machine/responses.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeSessionStore,
  type RuntimeSessionSettings,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type CreateRuntimeSessionInput,
  type RuntimeSessionProjection,
} from "../journal.js";
import { StoredRuntimeSession } from "../runtime-session.js";
import { RuntimeSessionExecution } from "../session-execution.js";
import { RuntimeContextChangeExecution } from "./context-change.js";
import { SessionKernel } from "./decision.js";
import { sandboxDeniedSettlement, sandboxRetryForCall } from "./sandbox-retry.js";
import type { SessionKernelHost } from "./turn-step.js";
import { SessionKernelDriver } from "./turn-step.js";

class MemoryJournal implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();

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
    foldLine(this.view, commit.line, this.view.position);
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
}

function execution(session: StoredRuntimeSession, turnAttemptEpoch = 1) {
  return new RuntimeSessionExecution(
    session.forTurnAttempt("turn-1", turnAttemptEpoch),
    "turn-1",
    turnAttemptEpoch,
    "catalog",
    "policy",
    "workspace-write",
    "workspace-1",
  );
}

test("Kernel completion waits for a durable auxiliary ModelRun", async () => {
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
      fact("model.settled", { modelRunId: "turn-1:model:0", outcome: "completed" }),
    ]),
  );
  const order: string[] = [];
  const host: SessionKernelHost = {
    async bindExecution() {
      return { execution: execution(session) };
    },
    async prepareModelRun() {
      throw new Error("main model must already be complete");
    },
    async planCall() {
      throw new Error("no Calls are pending");
    },
    async reconcileEffect(effect) {
      return { callId: effect.callId, outcome: "unknown" };
    },
    async beforeCompleteTurn(action) {
      const change = new RuntimeContextChangeExecution(
        session.forTurnAttempt(action.turnId, 1),
        "title",
        action.turnId,
        {
          kind: "conversation-title",
        },
      );
      await change.runModel({
        modelId: "model",
        settingsRevision: 1,
        async claim() {
          order.push("claim");
        },
        async invoke() {
          order.push("invoke");
          return {
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 2,
            },
          };
        },
      });
      order.push("emit");
      await change.complete();
    },
  };

  const result = await new SessionKernelDriver(session, host).run();

  assert.equal(result.action.type, "complete-turn");
  assert.deepEqual(order, ["claim", "invoke", "emit"]);
  const view = (await session.load()).view;
  assert.equal(view.contextChanges.title?.status, "settled");
  assert.equal(view.modelRuns["title:model:0"]?.status, "settled");
  assert.equal(view.turns["turn-1"]?.status, "settled");
});

test("ask_user admits its Response and CallResult atomically without a client Attempt or Effect", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn-1" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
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
        approval: {
          action: call.input,
          authority: { toolName: call.name, input: call.input },
          call,
          interactionId: "interaction-1",
          request: { kind: "question", prompt: "Answer the requested questions." },
          subjectRevision: 1,
        },
      },
    ],
    stepNumber: 0,
  });

  let modelClaims = 0;
  let modelInvocations = 0;
  const host: SessionKernelHost = {
    async bindExecution() {
      return { execution: initial };
    },
    async planCall(callId) {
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
    async prepareModelRun(action) {
      modelInvocations += 1;
      return {
        modelId: "model",
        settingsRevision: 1,
        async claim() {
          modelClaims += 1;
        },
        async invoke() {
          return {
            stepNumber: action.type === "invoke-model" ? action.stepNumber : 1,
            finishReason: "stop",
            outcome: "completed",
          };
        },
      };
    },
    async reconcileEffect(effect) {
      return { callId: effect.callId, outcome: "unknown" };
    },
  };
  const driver = new SessionKernelDriver(session, host);

  const waiting = await driver.step();
  assert.equal(waiting.action.type, "wait-interaction");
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

  const resumed = await driver.step();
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
  const host: SessionKernelHost = {
    async bindExecution() {
      hostCalls += 1;
      return { execution: execution(session) };
    },
    async planCall() {
      throw new Error("no Call is expected");
    },
    async prepareModelRun() {
      hostCalls += 1;
      throw new Error("queued next Turn must not run in this physical attempt");
    },
    async reconcileEffect() {
      throw new Error("no Effect is expected");
    },
  };

  const result = await new SessionKernelDriver(session, host).run();
  assert.equal(result.action.type, "complete-turn");
  let view = (await session.load()).view;
  assert.equal(view.turns["turn-1"]?.outcome, "completed");
  assert.equal(view.deliveries["queued-delivery"]?.status, "admitted");
  assert.equal(Object.keys(view.turns).length, 1);
  assert.equal(hostCalls, 1);

  const next = await new SessionKernelDriver(session, host).run();
  assert.equal(next.action.type, "start-turn");
  view = (await session.load()).view;
  assert.equal(view.deliveries["queued-delivery"]?.status, "admitted");
  assert.equal(Object.keys(view.turns).length, 1);

  await session.transition({ at: "2026-12-02T00:00:04.000Z", commitId: "turn-2:claimed" }, (current) =>
    SessionKernel.claimQueuedTurn(current, { turnId: "turn-2", deliveryIds: ["queued-delivery"] }),
  );
  view = (await session.load()).view;
  assert.equal(view.turns["turn-2"]?.status, "running");
  assert.equal(view.deliveries["queued-delivery"]?.turnId, "turn-2");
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

test("sandbox denial opens a fresh least-authority approval and retries the same Call", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn-1" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn-1" }),
    ]),
  );
  let activeExecution = execution(session, 1);
  await activeExecution.beginModelRun({ modelId: "model", settingsRevision: 1, stepNumber: 0 });
  const input = { command: "curl https://api.example.com", sandbox_permissions: "use_default" };
  await activeExecution.recordModelRun({
    finishReason: "tool-calls",
    outcome: "completed",
    parts: [{ type: "call", call: { callId: "bash-1", input, name: "bash", ordinal: 0 } }],
    stepNumber: 0,
  });
  const denialOutput = {
    ok: false,
    status: "partial",
    error: {
      code: "SANDBOX_DENIED",
      message: "Sandbox denied command execution",
      retryable: true,
      source: "bash",
    },
    data: {
      termination: {
        type: "sandbox-violation",
        retryId: "retry-1",
        violation: { type: "network", host: "api.example.com", port: 443, protocol: "https" },
      },
    },
  };
  let executions = 0;
  const host: SessionKernelHost = {
    async bindExecution() {
      return { execution: activeExecution };
    },
    async planCall(callId, scope) {
      const retry = sandboxRetryForCall(scope.view, callId);
      const effectiveInput = retry?.input ?? input;
      const accepted = SessionKernel.acceptedCallApproval(scope.view, callId) !== undefined;
      return {
        execution: {
          callId,
          action: effectiveInput,
          authority: retry?.authority ?? { toolName: "bash", input: effectiveInput },
          effectClass: "write",
          operationId: retry ? `${callId}:retry:${retry.retryId}` : callId,
          policy: "workspace",
        },
        decision:
          retry && !accepted
            ? {
                type: "approval",
                interactionId: "retry-approval",
                subjectRevision: 1,
                request: canonicalApprovalRequest("Allow exact network retry?"),
              }
            : { type: "allow", policy: "workspace" },
        effectInput: { toolName: "bash", input: effectiveInput },
        concurrency: "exclusive",
        async execute() {
          executions += 1;
          if (!retry) {
            return {
              callId,
              ...sandboxDeniedSettlement("bash", input, denialOutput)!,
              modelOutput: { type: "json", value: denialOutput },
            };
          }
          assert.deepEqual(retry.input.additional_permissions, { network: { enabled: true } });
          assert.equal(retry.input.sandbox_permissions, "with_additional_permissions");
          return {
            callId,
            outcome: "completed",
            output: { exitCode: 0, stdout: "ok" },
            modelOutput: { type: "json", value: { exitCode: 0, stdout: "ok" } },
          };
        },
      };
    },
    async prepareModelRun() {
      throw new Error("model must not resume before the retry settles");
    },
    async reconcileEffect(effect) {
      return { callId: effect.callId, outcome: "unknown" };
    },
  };
  const driver = new SessionKernelDriver(session, host);

  assert.equal((await driver.step()).action.type, "execute-calls");
  let view = (await session.load()).view;
  assert.equal(view.calls["bash-1"]?.status, "running");
  assert.equal(Object.values(view.attempts)[0]?.outcome, "sandbox-denied");

  assert.equal((await driver.step()).action.type, "execute-calls");
  assert.equal((await driver.step()).action.type, "wait-interaction");
  await session.respondToInteraction(
    {
      idempotencyKey: "approve-retry",
      interactionId: "retry-approval",
      subjectRevision: 1,
      value: { optionId: "accept" },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
  );
  activeExecution = execution(session, 2);
  assert.equal((await driver.step()).action.type, "execute-calls");

  view = (await session.load()).view;
  assert.equal(view.calls["bash-1"]?.outcome, "completed");
  assert.equal(Object.values(view.attempts).length, 2);
  assert.equal(Object.values(view.effects).length, 2);
  assert.equal(executions, 2);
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
  const driver = new SessionKernelDriver(session, {
    async bindExecution() {
      return { execution: writer };
    },
    async prepareModelRun() {
      throw new Error("unexpected model invocation");
    },
    async reconcileEffect() {
      throw new Error("unexpected reconciliation");
    },
    async planCall(callId) {
      return {
        execution: { callId, action: {}, authority: {}, effectClass: "read", operationId: callId, policy: "read" },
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
  });
  const step = driver.step();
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
