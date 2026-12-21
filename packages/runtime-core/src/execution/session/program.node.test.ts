import assert from "node:assert/strict";
import { test } from "node:test";

import { tool } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";

import { estimateModelContextTokens } from "../../context/active-context.js";
import { ContextEngine, type SessionModelContext } from "../../context/engine/context-engine.js";
import { estimateTextTokens } from "../../context/token-estimate.js";
import { canonicalPermissionGrantRequest, canonicalApprovalRequest } from "../../harness/hitl/responses.js";
import { sessionCanProgress } from "../../harness/interrupted-attempt.js";
import {
  sessionModelHistory,
  coveredHistoryLength,
  historyPrefixDigest,
  projectSessionModelMessages,
} from "../../harness/messages.js";
import { fact, transition } from "../../harness/session-machine/commit.js";
import {
  runTrackedPolicyReview,
  RuntimeContextChangeExecution,
} from "../../harness/session-machine/context-execution.js";
import { HostTransitions } from "../../harness/session-machine/host-transitions.js";
import { admitAndReceive, admitTurnInput, completeTurn } from "../../harness/session-machine/transitions.js";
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
  type RuntimeSessionRead,
} from "../../hosts/fenced/storage.js";
import { importedSessionHistory } from "../../hosts/runtime/history.js";
import { committedSessionChunks, SessionUIStream } from "../../hosts/runtime/ui-message-stream.js";
import { projectSessionUIMessages } from "../../hosts/runtime/ui-message.js";
import { pendingProviderCallIds } from "../../kernel/projection.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { defineAgentTool, manifestsToTools } from "../../tools/core/manifest.js";
import { toolCompleted } from "../../tools/core/outcome.js";
import { estimateReviewTokens } from "../../tools/guardian/prompt.js";
import { collectTranscript } from "../../tools/guardian/transcript.js";
import { createInteractionToolManifests } from "../../tools/interaction/ask-user.js";
import type { ExecutionPlane, ToolPlan } from "../../tools/orchestrator.js";
import { TurnServices } from "../../unified-exec/turn-services.js";
import { freezeToolResultOutput } from "../ai-sdk-values.js";
import { driveKernel } from "../core/kernel-host.js";
import { recordModelResult, type ModelStepEvent } from "../model-port/call/response.js";
import { ModelRunPreview } from "../model-port/stream/emission.js";
import { compilePermissionProfile } from "../policy/permissions.js";
import { openSessionCommitPublisher } from "../session-events/session-publisher.js";
import { completedSettlement, executeCalls } from "../tool-port/call-executor.js";
import { ActiveTurn } from "./active-turn.js";
import { admitTurnOwner, TurnPreparationRejectedError, type PhysicalOwner } from "./owner-boot.js";
import { runSessionLoop } from "./program.js";
import { StoredRuntimeSession } from "./session.js";
import type { SessionHostPorts } from "./turn-step-types.js";
import { SessionExecution as TurnExecution } from "./turn.js";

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

function serveQueue(session: StoredRuntimeSession, prepare: () => PhysicalOwner | Promise<PhysicalOwner>) {
  return runSessionLoop(session, {
    resume() {},
    async prepare() {
      return { physical: await prepare(), prepared: undefined };
    },
  });
}

function execution(session: StoredRuntimeSession, turnAttemptEpoch = 1, workspaceGeneration = "workspace-1") {
  return new HostTransitions(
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
      workspace: {
        root: "/workspace",
        access: "read-write",
        isolation: "direct",
        persistence: "host",
        externalSources: "unavailable",
      },
      network: { access: "disabled", protocols: [] },
      process: { shell: true, lifetime: "session", backgroundServices: "session-scoped" },
      guidance: { delivery: "Use workspace links." },
      permissions: { profileId: "workspace-write", enforcement: "managed", authorizationMode: "ask-for-approval" },
    },
  );
}

type ProgramTestHost = Partial<Omit<SessionHostPorts, "executionPlane" | "executionHost" | "bindExecution">> &
  Pick<SessionHostPorts, "modelTransport"> & {
    stopProcesses?(): Promise<void>;
    bindExecution(
      turnId: string,
      view: Readonly<SessionView>,
      callId?: string,
    ): Promise<{ readonly execution: HostTransitions }>;
    planSyntheticCall(callId: string, scope: Parameters<SessionHostPorts["modelTransport"]>[1]): Promise<ToolPlan>;
    reconcileSyntheticEffect(
      effect: SessionView["effects"][string],
      scope: Parameters<SessionHostPorts["modelTransport"]>[1],
    ): Promise<{ callId: string; outcome: "completed" | "failed" | "interrupted" | "unknown"; [key: string]: unknown }>;
  };

/** Program tests isolate loop scheduling from the real execution policy planner. */
function programTestHost(host: ProgramTestHost): SessionHostPorts {
  const executionPlane: Pick<ExecutionPlane, "execute" | "reconcile" | "stopProcesses"> = {
    stopProcesses: host.stopProcesses ?? (async () => {}),
    async execute(callIds, turnId, scope, _executionHost, dependencies) {
      await executeCalls(callIds, turnId, scope, {
        ...dependencies,
        supportsParallel: (callId) => scope.view.calls[callId]?.capability.name === "read_file",
        plan: (callId, current) => host.planSyntheticCall(callId, current),
      });
      return "progressed";
    },
    async reconcile(effect, scope, _executionHost, active) {
      const result = await host.reconcileSyntheticEffect(effect, scope);
      await active.settleCallExecution({ ...result, attemptId: effect.attemptId, effectId: effect.effectId });
      return "settled" as const;
    },
  };
  return {
    contextEngine: new ContextEngine(),
    workspaceAttached: false,
    persistAttachedBoundary: async () => {},
    waitAfter: async () => assert.fail("test did not provide a wait capability"),
    publishedThrough: async () => {},
    park: async () => true,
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
      supportsParallel: () => false,
      resolveCall: async () => {
        throw new Error("Program test executor owns the synthetic plan");
      },
      inspectEffect: async () => ({ state: "unknown", reason: { code: "TEST", message: "test" } }),
    },
  };
}

test("tool peers and cold recovery use the issuing projection while the guardian reads original evidence", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  const file = (filename: string) => ({
    type: "file" as const,
    filename,
    mediaType: "image/png",
    url: `https://files.invalid/${filename}`,
  });
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "opening" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn",
      delivery: {
        deliveryId: "entry",
        principal: { type: "user", id: "me" },
        parts: [{ kind: "text", text: "continue" }],
        history: [
          { id: "old", role: "user", parts: [file("old.png")] },
          { id: "recent", role: "user", parts: [file("recent.png")] },
          { id: "answer", role: "assistant", parts: [{ type: "text", text: "previous" }] },
        ],
      },
    }),
  );
  const { view } = await session.load();
  const history = sessionModelHistory(view);
  const through = history[2]!.id;
  const generation = { instructionDigest: "i", workspaceDigest: "w", toolCatalogDigest: "t", compactorVersion: "v" };
  const checkpoint = {
    ...generation,
    sourceHistoryRevision: view.position,
    sourceHistoryDigest: historyPrefixDigest(history, through)!,
    coveredThroughMessageId: through,
    state: { version: "runtime-context-v1" as const, summary: "summary" },
    revision: 1,
  };
  const reads: string[] = [];
  const context: SessionModelContext = {
    generation,
    limits: { contextWindow: 120000, maxOutputTokens: 20000 },
    model: new MockLanguageModelV4(),
    loadCheckpoint: () => checkpoint,
    fileOptions: {
      async prepareFile(part) {
        assert.equal(part.type, "file");
        reads.push(part.filename!);
        assert.notEqual(part.filename, "old.png");
        return [{ type: "file", mediaType: part.mediaType, data: new URL(part.url), filename: part.filename }];
      },
    },
  };
  const engine = new ContextEngine();
  const prepared = await engine.prepare(session.forTurnAttempt("turn", 1), view, "m", {
    modelId: "model",
    settingsRevision: 1,
    context,
    async claim() {},
  });
  assert.deepEqual(reads, ["recent.png"]);
  const evidence = await collectTranscript(
    history,
    coveredHistoryLength(history, view.position, checkpoint),
    "turn",
    (i) => history[i]!.project(context.fileOptions ?? {}),
  );
  assert.deepEqual(
    evidence.map((item) => item.author),
    ["user"],
  );
  assert.ok(!JSON.stringify(evidence).includes("summary"));
  const hot = await engine.messagesForTools("m", async () => assert.fail("live tool input was discarded"));
  assert.deepEqual(hot, prepared.messages);
  const cold = new ContextEngine();
  let opens = 0;
  const messages = await Promise.all(
    [0, 1].map(() =>
      cold.messagesForTools("m", async () => {
        opens++;
        return { view, context };
      }),
    ),
  );
  assert.equal(opens, 1);
  assert.deepEqual(messages, [prepared.messages, prepared.messages]);
  assert.deepEqual(reads, ["recent.png", "recent.png"]);
});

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
  const program = new TurnExecution(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    programTestHost({
      bindExecution: async () => ({ execution: execution(session) }),
      modelTransport: unexpected,
      planSyntheticCall: unexpected,
      reconcileSyntheticEffect: unexpected,
    }),
  );
  assert.deepEqual(await program.runTurnSteps(), { status: "failed", error });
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

  let release!: () => void, stop!: () => void;
  const drained = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stopping = new Promise<void>((resolve) => {
    stop = resolve;
  });
  host.executionPlane.stopProcesses = () => {
    stop();
    return drained;
  };
  const running = new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host).runTurnSteps();
  try {
    await Promise.race([running, stopping]);
    assert.notEqual((await session.load()).view.turns["turn-1"]?.status, "settled");
  } finally {
    release();
  }
  const result = await running;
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
  const driver = new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host);

  const waiting = await driver.next();
  assert.equal(waiting.action.type, "wait-interaction");
  let attachedWaits = 0;
  const attachedOrder: string[] = [];
  const retained = new TurnExecution(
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
  const recovered = new TurnExecution(reopened, { turnId: "turn-1", attemptEpoch: 2 }, host);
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
  const owner = { settingsRevision: 1 };
  assert.equal(await serveQueue(session, () => assert.fail("mail started a Turn")), null);
  await session.transition({ at, commitId: "input" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "input",
        source: { channel: "chat" },
        parts: [{ kind: "text", text: "continue" }],
      }),
    ]),
  );
  const claim = await serveQueue(session, () => owner);
  assert.ok(claim);
  const { turnId } = claim.attempt;
  assert.deepEqual(claim.projection.view.turns[turnId]?.cause, { deliveryId: "input" });
  const next = driveKernel(claim.projection.view);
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
  const claim = await serveQueue(session, () => ({
    settingsRevision: 1,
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

  assert.equal(await serveQueue(session, () => assert.fail("child mail started a root Turn")), null);
  await session.transition({ at, commitId: "user-input" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "user-input",
        source: { channel: "chat" },
        parts: [{ kind: "text", text: "Continue after the child report." }],
      }),
    ]),
  );
  const claim = await serveQueue(session, () => ({
    settingsRevision: 1,
  }));
  assert.ok(claim);
  assert.deepEqual(claim.projection.view.turns[claim.attempt.turnId]?.cause, { deliveryId: "user-input" });
  assert.deepEqual(driveKernel(claim.projection.view), {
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

  const result = await new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host).runTurnSteps();
  assert.equal(result.status, "completed");
  let view = (await session.load()).view;
  assert.equal(view.turns["turn-1"]?.outcome, "completed");
  assert.equal(view.deliveries["queued-delivery"]?.status, "admitted");
  assert.equal(Object.keys(view.turns).length, 1);
  assert.equal(hostCalls, 0);

  const physical = {
    settingsRevision: 1,
    recoverySnapshot: { execution: { contextSelection: null } } as RuntimeTurnAttemptRecord["recoverySnapshot"] & {},
  };
  await assert.rejects(
    admitTurnOwner(
      session,
      {
        deliveryId: "late",
        operation: "submit-message",
        principal: { type: "user", id: "user" },
        source: { channel: "test" },
        parts: [{ kind: "text", text: "late" }],
        expectedRevision: view.position,
      },
      physical,
    ),
    /already/,
  );
  let injected = false;
  const boot = () =>
    serveQueue(session, async () => {
      if (!injected) {
        injected = true;
        await session.transition({ at: new Date().toISOString(), commitId: "more-mail" }, () =>
          transition([
            fact("delivery.admitted", {
              deliveryId: "other",
              source: { channel: "chat" },
              principal: { type: "user", id: "user" },
            }),
          ]),
        );
      }
      return {
        settingsRevision: 1,
      };
    });
  const claims = (await Promise.all([boot(), boot()])).filter((claim) => claim !== null);
  assert.equal(claims.length, 1);
  const turnId = claims[0].attempt.turnId;
  assert.match(turnId, /^[0-9a-f]{32}$/);
  view = (await session.load()).view;
  assert.equal(view.turns[turnId]?.status, "running");
  assert.equal(view.deliveries["queued-delivery"]?.turnId, turnId);
  assert.equal(view.deliveries.other?.status, "admitted");
  assert.equal(claims[0].attempt.historyRevision, view.position - 1);
  const resumed: string[] = [];
  const ports = {
    resume(id: string) {
      resumed.push(id);
    },
    prepare: async () => ({ physical, prepared: "turn" }),
  };
  assert.equal(await runSessionLoop(session, ports), null);
  assert.deepEqual(resumed, [turnId]);
  await session.transition({ at: new Date().toISOString(), commitId: "complete" }, (view) =>
    completeTurn(view, turnId),
  );
  const next = await runSessionLoop(session, ports);
  assert.equal(next?.prepared, "turn");
  assert.equal(next?.projection.view.deliveries.other?.turnId, next?.attempt.turnId);
});

test("a refused preparation cannot overtake a concurrent child boot or withdraw a user input", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("child", journal);
  await session.transition({ at: new Date().toISOString(), commitId: "queued" }, () =>
    transition([
      fact("session.started", { parent: { sessionId: "parent", callId: "spawn" } }),
      fact("delivery.admitted", {
        deliveryId: "assignment",
        principal: { type: "agent", id: "parent" },
        source: { channel: "delegation" },
      }),
      fact("delivery.admitted", {
        deliveryId: "user",
        principal: { type: "user", id: "user" },
        source: { channel: "chat" },
      }),
    ]),
  );
  const refused = new TurnPreparationRejectedError("provider changed");
  await assert.rejects(
    serveQueue(session, () => {
      throw new Error("transport unavailable");
    }),
    /transport unavailable/,
  );
  assert.equal((await session.load()).view.deliveries.assignment.status, "admitted");
  const loser = await serveQueue(session, async () => {
    const winner = await serveQueue(new StoredRuntimeSession("child", journal), () => ({ settingsRevision: 1 }));
    assert.ok(winner);
    throw refused;
  });
  assert.equal(loser, null);
  const { view } = await session.load();
  const turnId = view.session.latestTurnId!;
  assert.equal(view.deliveries.assignment.turnId, turnId);
  assert.equal(view.deliveries.assignment.status, "consumed");
  await session.transition({ at: new Date().toISOString(), commitId: "complete" }, (current) =>
    completeTurn(current, turnId),
  );
  await assert.rejects(
    serveQueue(session, () => {
      throw refused;
    }),
    refused,
  );
  assert.equal((await session.load()).view.deliveries.user.status, "admitted");
});

test("a rejected child start settles only its pending parent input and survives a restart", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("child", journal);
  await session.transition({ at: new Date().toISOString(), commitId: "queued" }, () =>
    transition([
      fact("session.started", { parent: { sessionId: "parent", callId: "spawn" } }),
      fact("delivery.admitted", {
        deliveryId: "assignment",
        principal: { type: "agent", id: "parent" },
        source: { channel: "delegation" },
      }),
      fact("delivery.admitted", {
        deliveryId: "mail",
        principal: { type: "agent", id: "parent" },
        source: { agentMessage: { sender: "parent", taskName: "worker", taskId: "task", callId: "send" } },
      }),
      fact("delivery.admitted", {
        deliveryId: "report",
        source: { taskId: "subtask", callId: "child" },
      }),
    ]),
  );
  const reject = () => {
    throw TurnPreparationRejectedError.forCapabilityResponse(403, "private server message");
  };
  assert.equal(await serveQueue(session, reject), null);
  const recovered = new StoredRuntimeSession("child", journal);
  assert.equal(await serveQueue(recovered, () => assert.fail("refused work must not boot again")), null);
  const { view } = await recovered.load();
  assert.deepEqual(view.turns, {});
  for (const id of ["assignment", "mail"]) {
    assert.equal(view.deliveries[id].outcome, "failed");
    assert.match(view.deliveries[id].reason!, /403/);
  }
  assert.equal(view.deliveries.report.status, "admitted");
  assert.doesNotMatch(JSON.stringify(view), /private server message/);
});

const compactionSampleUsage = {
  inputTokens: 100,
  outputTokens: 20,
  inputTokenDetails: { noCacheTokens: 88, cacheReadTokens: 5, cacheWriteTokens: 7 },
  outputTokenDetails: { textTokens: 17, reasoningTokens: 3 },
  totalTokens: 120,
};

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
      return { usage: compactionSampleUsage };
    },
  });
  const view = (await session.load()).view;
  assert.equal(view.contextChanges["context-1"]?.status, "running");
  assert.equal(view.contextChanges["context-1"]?.trigger?.inputTokens, 42_000);
  assert.equal(view.modelRuns["context-1:model:0"]?.status, "settled");
  assert.deepEqual(view.modelRuns["context-1:model:0"]?.owner, { changeId: "context-1" });
  assert.equal(view.modelRuns["context-1:model:0"]?.usage?.inputTokens, 100);
  assert.equal(view.modelRuns["context-1:model:0"]?.usage?.cacheWriteTokens, 7);
  assert.equal(view.modelRuns["context-1:model:0"]?.usage?.reasoningTokens, 3);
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
      },
      modelId: "reviewer",
      settingsRevision: 1,
      claim: async (modelRunId) => {
        claimedId = modelRunId;
      },
      invoke: async () => ({
        usage: {
          inputTokens: 20,
          outputTokens: 4,
          inputTokenDetails: { noCacheTokens: 12, cacheReadTokens: 3, cacheWriteTokens: 5 },
          outputTokenDetails: { textTokens: 3, reasoningTokens: 1 },
          totalTokens: 24,
        },
      }),
    },
  );

  const view = (await session.load()).view;
  assert.match(claimedId, /^policy-review_[0-9a-f]{64}:model:0$/);
  assert.equal(view.modelRuns[claimedId]?.outcome, "completed");
  assert.deepEqual(view.modelRuns[claimedId]?.usage, {
    inputTokens: 20,
    outputTokens: 4,
    cacheReadTokens: 3,
    cacheWriteTokens: 5,
    reasoningTokens: 1,
  });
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
      usage: compactionSampleUsage,
    }),
  });

  assert.equal(claimedId, "context-1:model:1");
  const { view } = await session.load();
  assert.equal(view.modelRuns["context-1:model:1"]?.outcome, "completed");
});

for (const code of ["context_length_exceeded", "model_request_too_large"]) {
  test(`${code} compacts once and retries the same logical ModelRun`, () => recoverFromOverflow(code));
}

async function recoverFromOverflow(code: string) {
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
  const claims: string[] = [];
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
        async claim(modelRunId) {
          claims.push(modelRunId);
        },
        async invoke(messages) {
          invocations++;
          if (invocations === 1) throw { code };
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

  const step = await new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host).next();
  assert.equal(step.action.type, "invoke-model");
  assert.equal(invocations, 2);
  assert.equal(claims.length, 3);
  assert.equal(claims[0], "turn-1:model:0");
  assert.match(claims[1], /compaction/);
  assert.equal(claims[2], "turn-1:model:0");
  const view = (await session.load()).view;
  assert.equal(view.modelRuns["turn-1:model:0"]?.outcome, "completed");
  assert.equal(
    Object.values(view.contextChanges).some((change) => change.outcome === "completed"),
    true,
  );
}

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
        async execute() {
          invoked.push(callId);
          if (callId === "write_file") generation = "published-write";
          return { callId, outcome: "completed", output: "ok", modelOutput: { type: "text", value: "ok" } };
        },
      };
    },
  });
  const epoch = 1;
  const owner = () => new TurnExecution(session, { turnId: "turn-1", attemptEpoch: epoch }, host);
  const parked = await owner().next();
  assert.equal((await session.load()).view.interactions.approval?.approvalPlan?.workspaceGeneration, "published-write");
  assert.equal(parked.type, "progressed");
  assert.deepEqual(invoked, ["write_file"]);
  // The original physical owner waits for the durable response instead of
  // releasing the workspace and manufacturing a replacement attempt.
  const retained = new TurnExecution(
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
  const driver = new TurnExecution(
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

test("length truncation rejects every local and client Call before admission and preserves provider outcomes", async () => {
  const session = new StoredRuntimeSession("session", new MemoryJournal());
  await session.transition({ at: new Date().toISOString(), commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { turnId: "turn-1", cause: { policy: "test" }, follows: null }),
    ]),
  );
  const tools = manifestsToTools(createInteractionToolManifests());
  const local = ["bash", "spawn_agent", "ask_user"];
  const owner = execution(session);
  for (let stepNumber = 0; stepNumber < 4; stepNumber++) {
    const action = driveKernel((await session.load()).view);
    assert.equal(action.type, stepNumber === 0 ? "invoke-model" : "continue-model");
    await owner.beginModelRun({
      stepNumber,
      settingsRevision: 1,
      modelId: "model",
      continuation: action.type === "continue-model" ? action.continuation : undefined,
    });
    const provider = { toolName: "search", toolCallId: `search-${stepNumber}`, providerExecuted: true };
    const event = {
      finishReason: "length",
      response: {
        id: "generation-" + stepNumber,
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool-result",
                toolCallId: provider.toolCallId,
                toolName: provider.toolName,
                output: { type: "text", value: "result" },
              },
            ],
          },
        ],
      },
      usage: {},
      content: [
        { type: "tool-call", ...provider, input: {} },
        { type: "tool-result", ...provider, output: "result" },
        ...local.map((toolName) => ({
          type: "tool-call",
          toolName,
          toolCallId: `${toolName}-${stepNumber}`,
          input:
            toolName === "bash"
              ? { command: "echo hel" }
              : toolName === "spawn_agent"
                ? { task_name: "review", message: "check the" }
                : {},
        })),
      ],
    } as ModelStepEvent;
    const preview = new ModelRunPreview(owner.modelRunId(stepNumber), () => undefined);
    await owner.recordModelRun(recordModelResult("session", "turn-1", stepNumber, event, preview, tools, []));
    const { view } = await session.load();
    assert.equal(view.calls[provider.toolCallId]?.outcome, "completed");
    for (const tool of local) {
      const call = view.calls[`${tool}-${stepNumber}`];
      assert.equal(call.outcome, "failed");
      assert.equal(call.modelOutput?.type, "error-text");
      assert.match(call.modelOutput.value, /output token limit/);
    }
    assert.deepEqual(Object.keys(view.tasks), []);
    assert.deepEqual(Object.keys(view.childSessions), []);
    assert.deepEqual(Object.keys(view.interactions), []);
    assert.deepEqual(Object.keys(view.attempts), []);
    assert.deepEqual(Object.keys(view.effects), []);
    assert.match(JSON.stringify(await projectSessionModelMessages(view)), /complete arguments/);
  }
  assert.equal(driveKernel((await session.load()).view).type, "complete-turn");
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
        async invoke(messages, _signal, _output, _tokens, trailingUserNote) {
          sampled.push(trailingUserNote ?? "");
          assert.doesNotMatch(JSON.stringify(messages), /previous response reached/);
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
    await new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host).next();
  assert.equal(
    (await new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host).runTurnSteps()).status,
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
  const program = new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host);
  let ended = false;
  const running = program.runTurnSteps().then((outcome) => {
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

test("one fenced actor owns preparation, failure publication and release", async () => {
  const { createSessionRuntime } = await import("../../hosts/fenced/fenced-actor.js");
  const session = new StoredRuntimeSession("failed-open", new MemoryJournal());
  await session.transition({ at: new Date().toISOString(), commitId: "admit" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn",
      delivery: { deliveryId: "delivery", parts: [], principal: { id: "u", type: "user" } },
    }),
  );
  const events: string[] = [];
  const runtime = createSessionRuntime({
    session,
    owner: { turnId: "turn", attemptEpoch: 1 },
    open: async ({ resources }) => {
      events.push("open");
      resources.defer(() => {
        events.push("dispose");
      });
      throw new Error("workspace unavailable");
    },
    stream: new SessionUIStream({
      sessionId: session.sessionId,
      turnId: "turn",
      write: (chunk) => {
        events.push(chunk.type);
      },
    }),
    onCommit: (_line, view) => {
      events.push(view.turns.turn.outcome!);
    },
    release: async () => {
      events.push("release");
    },
  });
  const result = await runtime.run(new AbortController().signal);
  assert.equal(result.status, "failed");
  assert.equal(result.view.turns.turn?.error?.message, "workspace unavailable");
  assert.deepEqual(events, ["start", "open", "dispose", "failed", "message-metadata", "error", "finish", "release"]);
  await assert.rejects(runtime.run(new AbortController().signal), /already/);
  assert.equal((await session.load()).position, 2);
});

for (const source of ["signal", "host"]) {
  test(`a superseded owner releases resources without terminalizing its replacement (${source})`, async () => {
    const { createSessionRuntime } = await import("../../hosts/fenced/fenced-actor.js");
    const { TurnAbortError } = await import("./turn-control.js");
    const session = new StoredRuntimeSession("lost", new MemoryJournal());
    await session.transition({ at: new Date().toISOString(), commitId: "admit" }, (view) =>
      admitAndReceive(view, {
        turnId: "turn",
        delivery: { deliveryId: "delivery", parts: [], principal: { id: "u", type: "user" } },
      }),
    );
    const controller = new AbortController();
    const lost = new TurnAbortError("ownership-lost");
    let released = 0;
    const actor = createSessionRuntime({
      session,
      owner: { turnId: "turn", attemptEpoch: 1 },
      open: async () => {
        if (source === "signal") controller.abort(lost);
        throw lost;
      },
      stream: new SessionUIStream({
        sessionId: session.sessionId,
        turnId: "turn",
        write: (chunk) => assert.equal(chunk.type, "start"),
      }),
      release: async () => {
        released++;
      },
    });
    await assert.rejects(actor.run(controller.signal), (error) => error === lost);
    assert.equal(released, 1);
    assert.equal((await session.load()).view.turns.turn?.status, "running");
  });
}

test("a recovered generation and its steering delivery cross one boundary and the old prompt is never rewritten", async () => {
  const session = new StoredRuntimeSession("s", new MemoryJournal());
  const at = new Date().toISOString();
  const principal = { type: "user" as const, id: "u" };
  await session.transition({ at, commitId: "start" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn-1",
      delivery: { deliveryId: "opening", principal, parts: [{ kind: "text", text: "initial instruction" }] },
    }),
  );
  const owner = execution(session);
  await owner.beginModelRun({ stepNumber: 0, settingsRevision: 1, modelId: "model" });
  await session.transition({ at, commitId: "steering" }, (view) =>
    admitTurnInput(view, {
      turnId: "turn-1",
      deliveryId: "steer",
      mode: "follow-up",
      principal,
      parts: [{ kind: "text", text: "changed instruction" }],
    }),
  );
  const start = await session.load();
  const action = driveKernel(start.view);
  if (action.type !== "apply-steering") assert.fail("steering boundary required");
  await owner.applyTurnInput(start.position, action);
  const { view, position } = await session.load();
  assert.equal(position, start.position + 1);
  assert.equal(view.modelRuns["turn-1:model:0"]?.outcome, "interrupted");
  assert.equal(view.modelRuns["turn-1:model:0"]?.finishReason, "steered");
  assert.equal(view.deliveries.steer?.status, "consumed");
  assert.deepEqual(driveKernel(view), { type: "invoke-model", turnId: "turn-1", stepNumber: 1 });
  const messages = await projectSessionModelMessages(view);
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "user"],
  );
  assert.equal(JSON.stringify(messages).split("changed instruction").length, 2);
  await owner.beginModelRun({ stepNumber: 1, settingsRevision: 1, modelId: "model" });
  await owner.recordModelRun({ stepNumber: 1, outcome: "completed", finishReason: "stop" });
  assert.deepEqual(driveKernel((await session.load()).view), { type: "complete-turn", turnId: "turn-1" });
});

test("steering arriving during next-step preparation is accepted even after previous visible output", async () => {
  const session = new StoredRuntimeSession("s", new MemoryJournal());
  const at = new Date().toISOString();
  const principal = { type: "user" as const, id: "u" };
  await session.transition({ at, commitId: "start" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn-1",
      delivery: { deliveryId: "opening", principal, parts: [{ kind: "text", text: "initial instruction" }] },
    }),
  );
  const owner = execution(session);
  await owner.beginModelRun({ stepNumber: 0, settingsRevision: 1, modelId: "model" });
  await owner.recordModelRun({
    stepNumber: 0,
    outcome: "completed",
    finishReason: "length",
    parts: [
      { type: "content", content: { partId: "part", kind: "text", phase: "reply", ordinal: 0, value: "visible" } },
    ],
  });
  let invoked = 0;
  const host = programTestHost({
    bindExecution: async () => ({ execution: owner }),
    async modelTransport() {
      return {
        modelId: "model",
        settingsRevision: 1,
        async claim() {},
        context: {
          async loadCheckpoint() {
            await session.transition({ at, commitId: "steering" }, (view) =>
              admitTurnInput(view, {
                turnId: "turn-1",
                deliveryId: "steer",
                mode: "follow-up",
                principal,
                parts: [{ kind: "text", text: "changed instruction" }],
              }),
            );
            return null;
          },
          model: new MockLanguageModelV4(),
          limits: { contextWindow: 12000, maxOutputTokens: 1000 },
          generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
        },
        async invoke() {
          invoked++;
          return { stepNumber: 1, outcome: "completed", finishReason: "stop" };
        },
      };
    },
    planSyntheticCall: async () => assert.fail(),
    reconcileSyntheticEffect: async () => assert.fail(),
  });
  const published: number[] = [];
  const program = new TurnExecution(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    {
      ...host,
      async publishedThrough(position) {
        published.push(position);
      },
    },
  );
  assert.equal((await program.next()).type, "recheck");
  const boundary = await session.load();
  assert.equal(boundary.view.deliveries.steer?.status, "admitted");
  assert.equal((await program.next()).action.type, "apply-steering");
  assert.equal(published.at(-1), boundary.position);
  const { view } = await session.load();
  assert.equal(invoked, 0);
  assert.equal(view.deliveries.steer?.status, "consumed");
  assert.equal(Object.keys(view.modelRuns).length, 1);
  assert.deepEqual(driveKernel(view), { type: "invoke-model", turnId: "turn-1", stepNumber: 1 });
});

test("steering admitted while binding child mail wins at the same published prefix", async () => {
  const { session, writer } = await providerRound();
  await session.transition({ at: new Date().toISOString(), commitId: "mail" }, () =>
    transition([
      fact("delivery.admitted", {
        deliveryId: "mail",
        source: { taskId: "worker", callId: "spawn" },
        parts: [{ kind: "text", text: "child" }],
      }),
    ]),
  );
  let inject = true;
  const program = new TurnExecution(
    session,
    { turnId: "turn-1", attemptEpoch: 1 },
    programTestHost({
      async bindExecution() {
        if (inject) {
          inject = false;
          await session.transition({ at: new Date().toISOString(), commitId: "steer" }, (view) =>
            admitTurnInput(view, {
              turnId: "turn-1",
              deliveryId: "steer",
              mode: "follow-up",
              principal: { type: "user", id: "user" },
              parts: [{ kind: "text", text: "change" }],
            }),
          );
        }
        return { execution: writer };
      },
      async modelTransport() {
        return assert.fail();
      },
      async planSyntheticCall() {
        return assert.fail();
      },
      async reconcileSyntheticEffect() {
        return assert.fail();
      },
    }),
  );
  assert.equal((await program.next()).type, "recheck");
  assert.equal((await session.load()).view.deliveries.mail?.status, "admitted");
  assert.equal((await program.next()).action.type, "apply-steering");
  assert.equal((await program.next()).action.type, "receive-task-messages");
  const { view } = await session.load();
  assert.ok(view.deliveries.steer!.consumedAt! < view.deliveries.mail!.consumedAt!);
});

async function providerRound(journal = new MemoryJournal()) {
  const session = new StoredRuntimeSession("s", journal);
  const writer = execution(session);
  await session.transition({ at: new Date().toISOString(), commitId: "start" }, (view) =>
    admitAndReceive(view, {
      turnId: "turn-1",
      delivery: {
        deliveryId: "opening",
        principal: { type: "user", id: "user" },
        parts: [{ kind: "text", text: "ask" }],
      },
    }),
  );
  const base = { toolCallId: "provider-tool", toolName: "search", providerExecuted: true };
  const call = { type: "tool-call", input: { query: "query" }, ...base };
  const result = { type: "tool-result", output: "wire output", ...base };
  const text = { type: "text", text: "final message" };
  async function run(stepNumber: number, content: unknown[], deferred = false) {
    await writer.beginModelRun({ stepNumber, settingsRevision: 1, modelId: "provider" });
    const messages = [
      {
        role: "assistant",
        content: content.map((part) =>
          part === result
            ? {
                type: "tool-result",
                toolCallId: base.toolCallId,
                toolName: base.toolName,
                output: { type: "text", value: "sdk output" },
                providerOptions: { openai: { itemId: "result-id" } },
              }
            : part,
        ),
      },
    ];
    const event = {
      content,
      finishReason: "stop",
      response: { id: "generation", messages },
      usage: {},
    } as ModelStepEvent;
    const preview = new ModelRunPreview(writer.modelRunId(stepNumber), () => {});
    await writer.recordModelRun(
      recordModelResult(
        "s",
        "turn-1",
        stepNumber,
        event,
        preview,
        {
          ...manifestsToTools([
            ...createInteractionToolManifests(),
            defineAgentTool(
              "page_reader",
              tool({ inputSchema: z.object({ url: z.string() }) }),
              {
                capability: "external",
                effect: "read",
                trust: "open-world",
                execution: "inline",
                sourceProjection: { kind: "fetched-page" },
              },
              { summary: "Read one page." },
            ),
          ]),
          search: { type: "provider", id: "test.search", args: {}, supportsDeferredResults: deferred } as never,
        },
        [],
      ),
    );
    return (await session.load()).view;
  }
  return { run, call, result, text, session, writer };
}

test("a provider outcome followed by final text settles without an extra sample", async () => {
  const { run, call, result, text } = await providerRound();
  const view = await run(0, [call, result, text]);
  assert.equal(driveKernel(view).type, "complete-turn");
  const history = await projectSessionModelMessages(view);
  assert.match(JSON.stringify(history), /sdk output/);
  assert.doesNotMatch(JSON.stringify(history), /wire output/);
  assert.match(JSON.stringify(history), /result-id/);
  assert.equal(view.calls["provider-tool"]?.output, "wire output");
  assert.deepEqual(Object.keys(view.attempts), []);
});

async function recordedPageReads(contents: string[], journal?: MemoryJournal) {
  const { session, run, writer } = await providerRound(journal);
  const url = "https://example.org/report";
  for (const [step, content] of contents.entries()) {
    const callId = "fetch-" + step;
    const input = { url };
    const data = {
      type: "document",
      url,
      finalUrl: url,
      contentType: "text/plain",
      content,
      offset: 0,
      totalLength: content.length,
    };
    const output = { ok: true, status: "completed", data };
    await run(step, [{ type: "tool-call", toolCallId: callId, toolName: "page_reader", input }]);
    const modelOutput = freezeToolResultOutput({
      type: "text",
      value: "URL: " + data.finalUrl + "\nContent-Type: " + data.contentType + "\n\n" + content,
    });
    await writer.settleCallWithoutExecution({
      callId,
      source: "journal-native",
      outcome: "completed",
      output,
      modelOutput,
    });
  }
  return { session, run, view: (await session.load()).view };
}

async function pendingApproval(
  scenario:
    | "inspect"
    | "truncated-result"
    | "large-result"
    | "abort-inspection"
    | "invalid-command"
    | "normal"
    | "small"
    | "oversized"
    | "cancel"
    | "failure"
    | "stale"
    | "local",
) {
  const writes: string[] = [];
  let stored: Awaited<ReturnType<SessionModelContext["loadCheckpoint"]>> = null;
  class ApprovalJournal extends MemoryJournal {
    async dispatchHostOperation(): Promise<never> {
      assert.fail("Approval cannot dispatch a tool");
    }
    async settleHostOperation(): Promise<never> {
      assert.fail("Approval cannot settle a tool");
    }
    async loadHostOperation() {
      return null;
    }
    override async appendWithContextCheckpoint(
      id: string,
      position: number,
      commit: RuntimeSessionCommit,
      record: RuntimeContextCheckpointRecord,
    ) {
      const result = await super.appendWithContextCheckpoint(id, position, commit, record);
      writes.push(record.checkpoint.coveredThroughMessageId);
      stored = { ...record.binding, ...record.checkpoint, revision: writes.length };
      return result;
    }
  }
  const {
    session,
    run,
    view: previous,
  } = await recordedPageReads(["original evidence " + "q7FdT2Mz".repeat(2960)], new ApprovalJournal());
  const owner = { turnId: "turn-1", attemptEpoch: 1 };
  const input = {
    path: "/workspace/.git/description",
    content: "A1b2".repeat(scenario === "oversized" ? 5200 : scenario === "small" ? 2 : 900),
  };
  const before = await estimateReviewTokens(await collectTranscript(sessionModelHistory(previous)));
  await run(1, [{ type: "tool-call", toolCallId: "write", toolName: "write_file", input }]);
  const abort = new AbortController();
  const claims: string[] = [];
  const requests: string[] = [];
  const inspections: string[] = [];
  let inspected = false;
  const model = new MockLanguageModelV4({
    async doStream({ prompt, responseFormat }) {
      const tokens = estimateModelContextTokens(prompt);
      const reviewing = responseFormat?.type === "json" && responseFormat.name === "approval_review";
      if (
        reviewing &&
        !inspected &&
        ["inspect", "large-result", "truncated-result", "abort-inspection", "invalid-command"].includes(scenario)
      ) {
        inspected = true;
        const extra = scenario === "invalid-command" ? { sandbox_permissions: "require_escalated" } : {};
        return {
          stream: convertArrayToReadableStream([
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: "inspect",
              toolName: "bash",
              input: JSON.stringify({ command: "ls .git", ...extra }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: undefined },
              usage: {
                inputTokens: { total: tokens, noCache: tokens, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ]),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "review" },
          {
            type: "text-delta",
            id: "review",
            delta: reviewing
              ? JSON.stringify({
                  outcome: "allow",
                  risk_level: "low",
                  user_authorization: "high",
                  rationale: "ok",
                })
              : "Summary of the page",
          },
          { type: "text-end", id: "review" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: tokens, noCache: tokens, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });
  const decide = async () => {
    const initial = await session.load();
    await using commits = openSessionCommitPublisher({ session, initial, deliver() {} });
    const services = new TurnServices();
    const active = new ActiveTurn(
      session,
      owner,
      {
        frozenSettings: {
          authorizationMode: "risk-based-approval",
          workspacePermissionProfile: compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] })
            .profile,
          fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
        },
        frozenCatalog: { manifests: [], tools: {}, toolOrder: [] },
        workspaceAttached: true,
        workspaceDigest: () => "workspace",
        environment: () => assert.fail(),
        async runReviewCommand(command, signal) {
          inspections.push(command);
          if (scenario === "abort-inspection") abort.abort();
          signal.throwIfAborted();
          return {
            type: "exit",
            outputMetadata: {
              stdout: { truncated: scenario === "truncated-result", totalBytes: 20 },
              stderr: { truncated: false, totalBytes: 0 },
            },
            stdout: "review-only-evidence".repeat(scenario === "large-result" ? 10000 : 1),
            stderr: "",
            exitCode: 0,
          };
        },
        executionOptions: () => assert.fail("Approval must not execute the pending file write"),
        loadCheckpoint: () => stored,
        saveBoundary({ modelRunId }) {
          if (modelRunId) claims.push(modelRunId);
        },
        async park() {
          return false;
        },
        async prepareModel() {
          assert.fail();
        },
        fileOptions: () => ({}),
        onRetry() {
          assert.fail();
        },
        async [Symbol.asyncDispose]() {},
        currentModel: {
          model,
          modelId: "provider",
          providerId: "test",
          settingsRevision: 1,
          instructions: "Review test",
          reasoningEffort: "none",
          authorizationMode: "risk-based-approval",
          limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
          remoteCompaction:
            scenario === "local"
              ? undefined
              : {
                  binding: "p",
                  message: () => ({ role: "assistant", content: "opaque checkpoint" }),
                  async compact({ messages }) {
                    requests.push(JSON.stringify(messages));
                    if (scenario === "failure") throw new Error("unable to summarize");
                    if (scenario === "cancel") abort.abort();
                    if (scenario === "stale") {
                      await execution(session).settleCallWithoutExecution({
                        callId: "write",
                        source: "journal-native",
                        outcome: "completed",
                        output: "already done",
                        modelOutput: { type: "text", value: "already done" },
                      });
                    }
                    return {
                      state: {
                        version: "responses-compaction-v2",
                        binding: "p",
                        itemId: "c",
                        encryptedContent: "sealed",
                      },
                      usage: compactionSampleUsage,
                    };
                  },
                },
        },
      },
      abort.signal,
      services,
      commits,
      () => {},
    );
    try {
      await active.open();
      const plan = await active.executionPlane.freezePlan(initial.view, "write", "p");
      return plan.decision;
    } finally {
      await services.close();
    }
  };
  return { session, decide, input, before, requests, writes, claims, model, previous, inspections };
}

test("inspection and verdict claim separate model runs for one review without executing the pending call", async () => {
  const { session, decide, model, claims, inspections } = await pendingApproval("inspect");
  assert.equal((await decide()).type, "allow");
  assert.deepEqual(inspections, ["ls .git"]);
  assert.equal(model.doStreamCalls.length, 2);
  assert.match(JSON.stringify(model.doStreamCalls[1]!.prompt), /review-only-evidence/);
  const { view } = await session.load();
  const reviews = Object.values(view.contextChanges).filter((change) => change.kind === "policy-review");
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.outcome, "completed");
  const runs = Object.values(view.modelRuns).filter(
    (run) => "changeId" in run.owner && run.owner.changeId === reviews[0]!.changeId,
  );
  assert.deepEqual(
    runs.map((run) => run.modelRunId),
    claims.slice(1),
  );
  assert.deepEqual(
    runs.map((run) => [run.finishReason, run.usage?.outputTokens]),
    [
      ["tool-calls", 5],
      ["stop", 1],
    ],
  );
  assert.doesNotMatch(JSON.stringify(view), /review-only-evidence/);
  assert.equal(view.calls.write?.status, "requested");
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal((await decide()).type, "deny");
  assert.equal(model.doStreamCalls.length, 2);
  assert.equal(inspections.length, 1);
});

test("invalid inspection arguments, abort, truncated and oversized output fail without another model request", async () => {
  for (const scenario of ["invalid-command", "abort-inspection", "large-result", "truncated-result"] as const) {
    const { session, decide, model, inspections } = await pendingApproval(scenario);
    assert.equal((await decide()).type, "deny", scenario);
    assert.equal(model.doStreamCalls.length, 1);
    assert.deepEqual(inspections, scenario === "invalid-command" ? [] : ["ls .git"]);
    const { view } = await session.load();
    assert.equal(
      Object.values(view.contextChanges).find((change) => change.kind === "policy-review")?.outcome,
      "failed",
    );
    assert.doesNotMatch(JSON.stringify(view), /review-only-evidence/);
    assert.equal(Object.keys(view.attempts).length, 0);
  }
});

test("final approval budgets the frozen action, compacts once and preserves unresolved work and user intent", async () => {
  const { session, decide, input, before, requests, writes, claims, model, previous } = await pendingApproval("normal");
  assert.ok(before < 18_000, String(before));
  assert.equal((await decide()).type, "allow");
  assert.equal(model.doStreamCalls.length, 1);
  const { prompt, responseFormat } = model.doStreamCalls[0]!;
  assert.equal(responseFormat?.type, "json");
  const size =
    estimateModelContextTokens(prompt) +
    estimateTextTokens(JSON.stringify(responseFormat)) +
    estimateTextTokens(JSON.stringify(model.doStreamCalls[0]!.tools));
  assert.ok(size <= 19_000, String(size));
  const evidence = prompt.at(-1);
  assert.ok(evidence?.role === "user" && evidence.content[0]?.type === "text");
  const first = JSON.parse(evidence.content[0].text);
  assert.equal(first.author, "user");
  assert.match(JSON.stringify(first.content), /ask/);
  const last = evidence.content.at(-1);
  assert.ok(last?.type === "text");
  const approval = JSON.parse(last.text.split("\n")[1]!);
  assert.equal(approval.toolCallId, "write");
  assert.deepEqual(approval.action.action, input);
  assert.equal(approval.action.authority.accesses[0].path, input.path);
  assert.doesNotMatch(JSON.stringify(prompt), /original evidence|opaque checkpoint/);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /original evidence/);
  assert.ok(!requests[0]!.includes(input.content));
  assert.deepEqual(writes, [sessionModelHistory(previous).at(-1)!.id]);
  assert.equal(claims.length, 2);
  const { view } = await session.load();
  assert.equal(view.calls.write?.status, "requested");
  assert.ok(Object.values(view.contextChanges)[0]!.trigger!.inputTokens > 20_000);
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.deepEqual(
    Object.values(view.contextChanges).map((change) => [change.kind, change.outcome]),
    [
      ["compaction", "completed"],
      ["policy-review", "completed"],
    ],
  );
  // Re-entering the same frozen action cannot claim another reviewer or compact again.
  assert.equal((await decide()).type, "deny");
  assert.equal(model.doStreamCalls.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(claims.length, 2);
});

test("final approval uses local compaction when available and skips it when the complete request fits", async () => {
  for (const scenario of ["small", "local"] as const) {
    const { decide, model, writes, previous } = await pendingApproval(scenario);
    assert.equal((await decide()).type, "allow");
    assert.equal(model.doStreamCalls.length, scenario === "local" ? 2 : 1);
    assert.deepEqual(writes, scenario === "local" ? [sessionModelHistory(previous).at(-1)!.id] : []);
    const prompt = model.doStreamCalls.at(-1)!.prompt;
    assert.ok(estimateModelContextTokens(prompt) <= 19_000);
    assert.doesNotMatch(JSON.stringify(prompt), /Summary of the page/);
  }
});

test("an unfit approval or aborted or failed compaction admits no reviewer and installs no checkpoint", async () => {
  for (const scenario of ["oversized", "cancel", "failure", "stale"] as const) {
    const { session, decide, model, requests, claims, writes } = await pendingApproval(scenario);
    assert.equal((await decide()).type, "deny", scenario);
    assert.equal(model.doStreamCalls.length, 0);
    assert.deepEqual(writes, []);
    assert.equal(requests.length, scenario === "oversized" ? 0 : 1);
    assert.equal(claims.length, requests.length);
    const { view } = await session.load();
    assert.ok(
      Object.values(view.contextChanges).every((change) => change.kind === "compaction" && change.outcome === "failed"),
    );
    assert.equal(Object.keys(view.attempts).length, 0);
    if (scenario === "stale") assert.equal(view.calls.write?.status, "settled");
  }
});

test("a frozen result reference is resolved once per preparation, including review estimation and compaction", async () => {
  const { session, run, writer } = await providerRound();
  await run(0, [
    { type: "tool-call", toolCallId: "read", toolName: "page_reader", input: { url: "https://example.org/" } },
  ]);
  await writer.settleCallWithoutExecution({
    callId: "read",
    source: "journal-native",
    outcome: "completed",
    output: "stored",
    modelOutputRef: { ref: "stored" },
  });
  let reads = 0;
  const { view } = await session.load();
  const context: SessionModelContext = {
    generation: {
      instructionDigest: "i",
      workspaceDigest: "w",
      toolCatalogDigest: "t",
      compactorVersion: "current",
      remoteBinding: "p",
    },
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
    automaticReview: true,
    loadCheckpoint: () => null,
    fileOptions: {
      resolveModelOutput() {
        reads++;
        return { type: "text", value: "frozen page" };
      },
    },
    remoteCompaction: {
      binding: "p",
      message: () => ({ role: "assistant", content: "short" }),
      async compact({ messages }) {
        assert.match(JSON.stringify(messages), /frozen page/);
        return {
          state: { version: "responses-compaction-v2", binding: "p", itemId: "c", encryptedContent: "sealed" },
          usage: compactionSampleUsage,
        };
      },
    },
  };
  for (const force of [false, true]) {
    const projection = await new ContextEngine().prepare(
      session.forTurnAttempt("turn-1", 1),
      view,
      "next",
      {
        modelId: "provider",
        settingsRevision: 1,
        context,
        async claim() {},
      },
      undefined,
      force,
    );
    assert.match(JSON.stringify(projection.messages), force ? /short/ : /frozen page/);
    assert.equal(reads, force ? 2 : 1);
  }
});

test("automatic review budgets attributed evidence and instructions independently of shared page text", async () => {
  const { session, view } = await recordedPageReads(Array(5).fill("q7FdT2Mz".repeat(685)));
  const attempt = session.forTurnAttempt("turn-1", 1);
  const claims: string[] = [];
  const visible: number[] = [];
  const context: SessionModelContext = {
    generation: {
      instructionDigest: "i",
      workspaceDigest: "w",
      toolCatalogDigest: "t",
      compactorVersion: "current",
      remoteBinding: "provider",
    },
    loadCheckpoint: () => null,
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
    onUsage: (tokens) => {
      visible.push(tokens);
    },
    remoteCompaction: {
      binding: "provider",
      message: () => ({ role: "assistant", content: "opaque checkpoint" }),
      async compact({ messages }) {
        assert.equal(JSON.stringify(messages).split("q7FdT2Mz".repeat(685)).length, 6);
        return {
          state: { version: "responses-compaction-v2", binding: "provider", itemId: "id", encryptedContent: "opaque" },
          usage: compactionSampleUsage,
        };
      },
    },
  };
  const prepare = (automaticReview: boolean) =>
    new ContextEngine().prepare(attempt, view, "next", {
      context: { ...context, automaticReview },
      modelId: "provider",
      settingsRevision: 1,
      async claim(id) {
        claims.push(id);
      },
    });
  const manual = await prepare(false);
  assert.ok(manual.inputTokens < 6_000);
  assert.equal(claims.length, 0);
  const automatic = await prepare(true);
  assert.equal(automatic.messages[0]?.content, "opaque checkpoint");
  assert.equal(claims.length, 1);
  assert.equal(visible[0], visible[1]);
  const change = Object.values((await session.load()).view.contextChanges)[0]!;
  assert.ok(change.trigger!.inputTokens >= 18_000);
  assert.equal(change.outcome, "completed");
});

test("a rejected local batch and its smaller requests settle under one successful context change", async () => {
  const { session, view } = await recordedPageReads(["first page", "second page"]);
  const claims: string[] = [];
  const model = new MockLanguageModelV4({
    async doStream() {
      if (claims.length === 1) throw Object.assign(new Error("overflow"), { code: "context_length_exceeded" });
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "s" },
          { type: "text-delta", id: "s", delta: "summary " + claims.length },
          { type: "text-end", id: "s" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });
  const result = await new ContextEngine().prepare(
    session.forTurnAttempt("turn-1", 1),
    view,
    "next",
    {
      modelId: "provider",
      settingsRevision: 1,
      async claim(id) {
        claims.push(id);
      },
      context: {
        generation: {
          instructionDigest: "i",
          toolCatalogDigest: "t",
          workspaceDigest: "w",
          compactorVersion: "current",
        },
        loadCheckpoint: () => null,
        model,
        limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
      },
    },
    undefined,
    true,
  );
  assert.equal(new Set(claims).size, 3);
  const latest = (await session.load()).view;
  assert.deepEqual(
    claims.map((id) => latest.modelRuns[id]?.outcome),
    ["failed", "completed", "completed"],
  );
  assert.deepEqual(
    Object.values(latest.contextChanges).map((change) => change.outcome),
    ["completed"],
  );
  assert.equal(latest.usage.total.inputTokens, 200);
  assert.equal(latest.usage.total.outputTokens, 40);
  assert.match(JSON.stringify(result.messages), /summary 3/);
  assert.deepEqual(await projectSessionModelMessages(latest), await projectSessionModelMessages(view));
});

test("each paid compaction batch settles once even when the last request fails before checkpoint installation", async () => {
  const { session, view } = await recordedPageReads(Array(15).fill("q7FdT2Mz".repeat(685)));
  const attempt = session.forTurnAttempt("turn-1", 1);
  const claims: string[] = [];
  let writes = 0;
  attempt.commitContextCheckpoint = async () => {
    writes++;
    throw new Error("partial checkpoint");
  };
  await assert.rejects(
    new ContextEngine().prepare(attempt, view, "next", {
      modelId: "provider",
      settingsRevision: 1,
      async claim(id) {
        claims.push(id);
      },
      context: {
        generation: {
          instructionDigest: "i",
          workspaceDigest: "w",
          toolCatalogDigest: "t",
          compactorVersion: "current",
          remoteBinding: "provider",
        },
        loadCheckpoint: () => null,
        model: new MockLanguageModelV4(),
        limits: { contextWindow: 20_000, maxOutputTokens: 2000 },
        remoteCompaction: {
          binding: "provider",
          message: (state) => ({ role: "assistant", content: state.itemId }),
          async compact() {
            if (claims.length === 3) throw new Error("third batch failed");
            return {
              state: {
                version: "responses-compaction-v2",
                binding: "provider",
                itemId: "cmp" + claims.length,
                encryptedContent: "opaque" + claims.length,
              },
              usage: compactionSampleUsage,
            };
          },
        },
      },
    }),
    /third batch failed/,
  );
  const latest = (await session.load()).view;
  assert.equal(writes, 0);
  assert.equal(new Set(claims).size, 3);
  assert.deepEqual(
    claims.map((id) => latest.modelRuns[id]?.outcome),
    ["completed", "completed", "failed"],
  );
  assert.deepEqual(
    Object.values(latest.contextChanges).map((change) => change.outcome),
    ["failed"],
  );
  assert.deepEqual(latest.usage.total, {
    inputTokens: 200,
    outputTokens: 40,
    cacheReadTokens: 10,
    cacheWriteTokens: 14,
    reasoningTokens: 6,
  });
  assert.deepEqual(
    sessionModelHistory(latest).map((item) => item.digest),
    sessionModelHistory(view).map((item) => item.digest),
  );
});

test("checkpoint replay reserves the prompt budget for users even when child reports have the same SDK role", async () => {
  const { session } = await providerRound();
  const user = { type: "user" as const, id: "user" };
  const mail = { agentMessage: { sender: "child", taskId: "child-task", taskName: "child", callId: "send" } } as const;
  const quoted = "<agent_message>literal user text</agent_message>";
  await session.transition({ at: new Date().toISOString(), commitId: "messages" }, () =>
    transition([
      fact("delivery.admitted", { deliveryId: "mail", source: mail }),
      fact("delivery.consumed", {
        deliveryId: "mail",
        turnId: "turn-1",
        parts: [{ kind: "text", text: "报告".repeat(13_000) }],
      }),
      fact("delivery.admitted", { deliveryId: "host", source: { channel: "runtime" } }),
      fact("delivery.consumed", {
        deliveryId: "host",
        turnId: "turn-1",
        parts: [{ kind: "text", text: "host notice" }],
      }),
      fact("delivery.admitted", { deliveryId: "follow-up", principal: user }),
      fact("delivery.consumed", { deliveryId: "follow-up", turnId: "turn-1", parts: [{ kind: "text", text: quoted }] }),
      fact("delivery.admitted", {
        deliveryId: "live",
        source: { agentMessage: { ...mail.agentMessage, callId: "latest" } },
      }),
      fact("delivery.consumed", {
        deliveryId: "live",
        turnId: "turn-1",
        parts: [{ kind: "text", text: "live evidence" }],
      }),
    ]),
  );
  const { view } = await session.load();
  const history = sessionModelHistory(view);
  const original = await projectSessionModelMessages(view);
  assert.deepEqual(
    history.map((item) => item.source),
    ["user", "agent", "host", "user", "agent"],
  );
  assert.ok(original.every((message) => message.role === "user"));
  const generation = {
    instructionDigest: "i",
    toolCatalogDigest: "t",
    workspaceDigest: "w",
    compactorVersion: "current",
  };
  const coveredThroughMessageId = "delivery:follow-up";
  const context: SessionModelContext = {
    generation,
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 128_000, maxOutputTokens: 1_000 },
    loadCheckpoint: () => ({
      ...generation,
      revision: 1,
      sourceHistoryRevision: view.position,
      sourceHistoryDigest: historyPrefixDigest(history, coveredThroughMessageId)!,
      coveredThroughMessageId,
      state: { version: "runtime-context-v1", summary: "covered reports" },
    }),
  };
  const replay = await new ContextEngine().messagesForTools("next", async () => ({ view, context }));
  assert.equal(replay.length, 4);
  assert.deepEqual(replay.slice(0, 2), [original[0], original[3]]);
  assert.match(JSON.stringify(replay[2]), /covered reports/);
  assert.deepEqual(replay[3], original[4]);
  assert.equal((await session.load()).position, view.position);
});

test("switching models and permissions reuses a local summary and budgets the current instructions", async () => {
  const { session, view } = await recordedPageReads(["old evidence " + "x".repeat(42_000), "latest evidence"]);
  const history = sessionModelHistory(view);
  const coveredThroughMessageId = history.find((item) => item.source === "model")!.id;
  const generation = {
    instructionDigest: canonicalDigest("full-access"),
    workspaceDigest: "workspace",
    toolCatalogDigest: "tools",
    compactorVersion: "current",
  };
  const instructions = "risk-based-approval";
  const context: SessionModelContext = {
    generation: { ...generation, instructionDigest: canonicalDigest(instructions) },
    instructions,
    automaticReview: true,
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
    loadCheckpoint: () => ({
      ...generation,
      revision: 1,
      sourceHistoryRevision: view.position,
      sourceHistoryDigest: historyPrefixDigest(history, coveredThroughMessageId)!,
      coveredThroughMessageId,
      state: { version: "runtime-context-v1", summary: "saved summary" },
    }),
  };
  const { messages, inputTokens } = await new ContextEngine().prepare(
    session.forTurnAttempt("turn-1", 1),
    view,
    "next",
    {
      context,
      modelId: "another-model",
      settingsRevision: 2,
      async claim() {
        assert.fail("the covered prefix was sent for compaction again");
      },
    },
  );
  assert.equal(inputTokens, estimateModelContextTokens(messages) + estimateTextTokens(instructions));
  assert.match(JSON.stringify(messages), /ask.*saved summary.*latest evidence/);
  assert.doesNotMatch(JSON.stringify(messages), /old evidence/);
  const cold = await new ContextEngine().messagesForTools("next", async () => ({ view, context }));
  assert.deepEqual(cold, messages);
  assert.equal((await session.load()).position, view.position);
});

test("checkpoint compatibility requires the original instructions for remote compaction", async () => {
  const { view } = await recordedPageReads(["original evidence"]);
  const history = sessionModelHistory(view);
  const coveredThroughMessageId = history.at(-1)!.id;
  const generation = {
    instructionDigest: "original",
    workspaceDigest: "workspace",
    toolCatalogDigest: "tools",
    compactorVersion: "current",
    remoteBinding: "provider",
  };
  const context: SessionModelContext = {
    generation,
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 20_000, maxOutputTokens: 2_000 },
    loadCheckpoint: () => ({
      ...generation,
      revision: 1,
      sourceHistoryRevision: view.position,
      sourceHistoryDigest: historyPrefixDigest(history, coveredThroughMessageId)!,
      coveredThroughMessageId,
      state: { version: "responses-compaction-v2", binding: "provider", itemId: "id", encryptedContent: "sealed" },
    }),
    remoteCompaction: {
      binding: "provider",
      message: () => ({ role: "assistant", content: "remote summary" }),
      async compact() {
        assert.fail("cold replay must not compact");
      },
    },
  };
  const replay = (instructionDigest: string) =>
    new ContextEngine().messagesForTools("next", async () => ({
      view,
      context: { ...context, generation: { ...generation, instructionDigest } },
    }));
  assert.equal((await replay("original"))[0]?.content, "remote summary");
  assert.match(JSON.stringify(await replay("changed")), /original evidence/);
});

test("repeated web reads keep the journal and review evidence intact across cold tool recovery", async () => {
  const { session, view } = await recordedPageReads(["original evidence", "original evidence", "corrected evidence"]);
  const history = sessionModelHistory(view);
  const firstRead = history.find((item) => item.source === "model")!;
  const generation = {
    instructionDigest: "i",
    workspaceDigest: "w",
    toolCatalogDigest: "t",
    compactorVersion: "current",
  };
  const context: SessionModelContext = {
    generation,
    model: new MockLanguageModelV4(),
    limits: { contextWindow: 12_000, maxOutputTokens: 1_000 },
    // An otherwise valid checkpoint from a different projection must not hide the first full result.
    loadCheckpoint: () => ({
      ...generation,
      compactorVersion: "previous",
      revision: 1,
      sourceHistoryRevision: view.position,
      sourceHistoryDigest: historyPrefixDigest(history, firstRead.id)!,
      coveredThroughMessageId: firstRead.id,
      state: { version: "runtime-context-v1", summary: "stale" },
    }),
  };
  const engine = new ContextEngine();
  const { messages } = await engine.prepare(session.forTurnAttempt("turn-1", 1), view, "next", {
    context,
    modelId: "provider",
    settingsRevision: 1,
    async claim() {
      assert.fail("unexpected sample");
    },
  });
  const cold = await new ContextEngine().messagesForTools("next", async () => ({ view, context }));
  assert.deepEqual(cold, messages);
  assert.equal(messages.filter((m) => m.role === "tool").length, 3);
  assert.equal(JSON.stringify(messages).split("original evidence").length, 2);
  assert.match(JSON.stringify(messages), /corrected evidence/);
  assert.equal(JSON.stringify(await collectTranscript(sessionModelHistory(view))).split("original evidence").length, 3);
  assert.equal((await session.load()).position, view.position);
});

test("a provider outcome ending a step continues and preserves its native position after text", async () => {
  const { run, call, result, text } = await providerRound();
  const view = await run(0, [call, text, result]);
  assert.equal(driveKernel(view).type, "invoke-model");
  const history = await projectSessionModelMessages(view);
  const parts = history.flatMap((message) =>
    Array.isArray(message.content) ? message.content.map((part) => part.type) : [],
  );
  assert.deepEqual(parts.slice(-3), ["tool-call", "text", "tool-result"]);
});

test("a missing non-deferred provider receipt closes as unknown and never enters host execution", async () => {
  const { run, call } = await providerRound();
  const view = await run(0, [call]);
  assert.equal(view.calls["provider-tool"]?.outcome, "interrupted");
  assert.equal(driveKernel(view).type, "invoke-model");
  assert.match(JSON.stringify(await projectSessionModelMessages(view)), /may already have taken effect/);
  assert.deepEqual(Object.keys(view.effects), []);
});

test("a deferred provider call receives a single result in the later SDK response, including across a replay", async () => {
  const { run, call, result, text } = await providerRound();
  const pending = await run(0, [call], true);
  assert.equal(pending.calls["provider-tool"]?.status, "requested");
  assert.deepEqual(driveKernel(pending), { type: "invoke-model", turnId: "turn-1", stepNumber: 1 });
  const settled = await run(1, [result, text]);
  assert.equal(settled.calls["provider-tool"]?.outcome, "completed");
  assert.equal(driveKernel(settled).type, "complete-turn");
  const messages = await projectSessionModelMessages(settled);
  assert.doesNotMatch(JSON.stringify(messages[1]), /tool-result/);
  assert.match(JSON.stringify(messages[2]), /tool-result/);
  assert.equal(JSON.stringify(messages).split("sdk output").length, 2);
  assert.deepEqual(Object.keys(settled.effects), []);
});

test("a checkpoint cannot split a deferred receipt from its issuer when a second call stays open", async () => {
  const { session, run, call, result } = await providerRound();
  await run(0, [call], true);
  const view = await run(1, [result, { ...call, toolCallId: "pending" }], true);
  assert.deepEqual([...pendingProviderCallIds(view, "turn-1")], ["pending"]);
  const engine = new ContextEngine();
  const { messages } = await engine.prepare(session.forTurnAttempt("turn-1", 1), view, "next", {
    modelId: "provider",
    settingsRevision: 1,
    async claim() {},
    context: {
      loadCheckpoint: () => null,
      model: new MockLanguageModelV4(),
      limits: { contextWindow: 12_000, maxOutputTokens: 1_000, autoCompactTokenLimit: 100 },
      generation: {
        instructionDigest: "i",
        toolCatalogDigest: "t",
        workspaceDigest: "w",
        compactorVersion: "v",
        remoteBinding: "provider",
      },
      remoteCompaction: {
        binding: "provider",
        async compact({ messages }) {
          assert.deepEqual(
            messages.map((m) => m.role),
            ["user"],
          );
          return {
            state: {
              version: "responses-compaction-v2",
              binding: "provider",
              itemId: "cmp",
              encryptedContent: "sealed",
            },
            usage: compactionSampleUsage,
          };
        },
        message: () => ({ role: "assistant", content: [{ type: "custom", kind: "openai.compaction" }] }),
      },
    },
  });
  const original = await projectSessionModelMessages(view);
  assert.deepEqual(messages.slice(1), original.slice(1));
  assert.equal((await session.load()).view.calls.pending?.status, "requested");
});

test("a provider result cannot settle an unknown, duplicate or unrelated call", async () => {
  const { run, result } = await providerRound();
  await assert.rejects(run(0, [result]), /provider .*call/i);
  const duplicate = await providerRound();
  await assert.rejects(duplicate.run(0, [duplicate.call, duplicate.result, duplicate.result]), /duplicate|twice/i);
});

for (const arrival of ["queued", "preparation", "sampling", "unanswered approval", "unanswered question"])
  test("deferred provider results precede steering during " + arrival, async () => {
    const { session, writer, run, call } = await providerRound();
    const mixed = arrival === "unanswered approval";
    const write = { type: "tool-call", toolName: "write_file", toolCallId: "write", input: {} };
    const asking = arrival === "unanswered question";
    const question = {
      type: "tool-call",
      toolName: "ask_user",
      toolCallId: "ask",
      input: {
        questions: [
          { id: "name", header: "Name", question: "Choose?", options: [{ label: "one", description: "one" }] },
        ],
      },
    };
    await run(0, asking ? [call, question] : mixed ? [call, write] : [call], true);
    const steer = () =>
      session.transition({ at: new Date().toISOString(), commitId: "steer" }, (view) =>
        admitTurnInput(view, {
          turnId: "turn-1",
          deliveryId: "steer",
          mode: "follow-up",
          principal: { type: "user", id: "user" },
          parts: [{ kind: "text", text: "change" }],
        }),
      );
    if (arrival === "queued") await steer();
    let samples = 0;
    const host = programTestHost({
      bindExecution: async () => ({ execution: writer }),
      async modelTransport(_action, _scope, pending) {
        assert.deepEqual([...pending], ["provider-tool"]);
        return {
          modelId: "provider",
          settingsRevision: 1,
          async claim() {},
          context: {
            async loadCheckpoint() {
              if (arrival === "preparation") await steer();
              return null;
            },
            model: new MockLanguageModelV4(),
            limits: { contextWindow: 12000, maxOutputTokens: 1000 },
            generation: { instructionDigest: "i", toolCatalogDigest: "t", workspaceDigest: "w", compactorVersion: "v" },
          },
          async invoke(messages, signal) {
            assert.doesNotMatch(JSON.stringify(messages), /change/);
            if (arrival === "sampling") await steer();
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
            signal.throwIfAborted();
            samples++;
            return {
              stepNumber: 1,
              outcome: "completed",
              finishReason: "stop",
              parts: [
                {
                  type: "tool-result",
                  ordinal: 0,
                  result: {
                    type: "tool-result",
                    toolName: "search",
                    toolCallId: "provider-tool",
                    output: { type: "text", value: "found" },
                  },
                },
              ],
            };
          },
        };
      },
      planSyntheticCall: async (callId) => ({
        execution: { callId, action: {}, authority: {}, effectClass: "write", operationId: callId, policy: "policy" },
        decision: {
          type: "approval",
          interactionId: "approve-write",
          subjectRevision: 1,
          request: canonicalApprovalRequest("Write?"),
        },
        effectInput: {},
        execute: async () => assert.fail("unanswered write must never execute"),
      }),
      reconcileSyntheticEffect: async () => assert.fail(),
    });
    const program = new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host);
    if (mixed || asking) {
      if (!asking) assert.equal((await program.next()).action.type, "execute-calls");
      assert.equal(driveKernel((await session.load()).view).type, "wait-interaction");
      await steer();
      assert.equal(sessionCanProgress((await session.load()).view, "turn-1"), true);
      const prefix = await session.load();
      assert.equal((await program.next()).action.type, "apply-steering");
      const { view } = await session.load();
      for await (const line of session.streamJournal(prefix.position)) {
        const frames = [...committedSessionChunks(line, view, "s", "turn-1")];
        assert.equal(frames.filter((frame) => frame.type === "reset-step").length, 1);
        assert.ok(
          frames.some((frame) => frame.type === "tool-input-available" && frame.toolCallId === "provider-tool"),
        );
        assert.ok(!frames.some((frame) => frame.type === "tool-input-available" && frame.toolCallId === "ask"));
        assert.ok(!frames.some((frame) => frame.type === "steering-message"));
        break;
      }
      if (asking) {
        assert.equal(view.calls.ask?.status, "settled");
        assert.equal(Object.values(view.interactions)[0]?.status, "settled");
      } else {
        assert.equal(view.interactions["approve-write"]?.outcome, "withdrawn");
        assert.equal(view.calls.write?.outcome, "rejected");
      }
      assert.equal(view.deliveries.steer?.status, "admitted");
    }
    assert.equal((await program.next()).action.type, "invoke-model");
    assert.equal(samples, 1);
    const { view } = await session.load();
    assert.equal(view.calls["provider-tool"]?.outcome, "completed");
    assert.equal(view.deliveries.steer?.status, "admitted");
    assert.equal((await program.next()).action.type, "apply-steering");
    assert.equal((await session.load()).view.deliveries.steer?.status, "consumed");
  });

async function pendingApprovalBatch(sibling: "none" | "approval" | "permission-grant") {
  const batch = sibling !== "none";
  const session = new StoredRuntimeSession("s", new MemoryJournal());
  const at = new Date().toISOString(),
    principal = { type: "user" as const, id: "u" };
  await session.transition({ at, commitId: "start" }, (view) =>
    admitAndReceive(view, { turnId: "turn-1", delivery: { deliveryId: "opening", principal, parts: [] } }),
  );
  const writer = execution(session);
  await writer.beginModelRun({ stepNumber: 0, settingsRevision: 1, modelId: "model" });
  await writer.recordModelRun({
    finishReason: "tool-calls",
    outcome: "completed",
    stepNumber: 0,
    parts: (batch ? ["a", "b"] : ["a"]).map((callId, ordinal) => ({
      type: "call",
      call: {
        name: callId === "b" && sibling === "permission-grant" ? "request_permissions" : "bash",
        callId,
        input:
          callId === "b" && sibling === "permission-grant"
            ? { permissions: { file_system: { write: ["/workspace/output.txt"] } }, reason: "Write" }
            : {},
        ordinal,
      },
    })),
  });
  const accept = () =>
    session.respondToInteraction(
      { interactionId: "approval-a", idempotencyKey: "accept", subjectRevision: 1, value: { optionId: "accept" } },
      { principal },
    );
  const invoked: string[] = [];
  let inject = false;
  const host = programTestHost({
    async bindExecution() {
      if (inject) {
        inject = false;
        await accept();
      }
      return { execution: writer };
    },
    async modelTransport() {
      throw new Error("unexpected model");
    },
    async reconcileSyntheticEffect() {
      throw new Error("unexpected reconcile");
    },
    async planSyntheticCall(callId) {
      return {
        execution: { callId, action: {}, authority: {}, effectClass: "write", operationId: callId, policy: "policy" },
        decision:
          callId === "b" && sibling === "permission-grant"
            ? {
                type: "permission-grant",
                interactionId: "approval-b",
                subjectRevision: 1,
                request: canonicalPermissionGrantRequest("Write?"),
              }
            : {
                type: "approval",
                interactionId: "approval-" + callId,
                subjectRevision: 1,
                request: canonicalApprovalRequest("Run Bash?"),
              },
        effectInput: {},
        async execute() {
          invoked.push(callId);
          return { callId, outcome: "completed", output: "ok", modelOutput: { type: "text", value: "ok" } };
        },
      };
    },
  });
  const program = new TurnExecution(session, { turnId: "turn-1", attemptEpoch: 1 }, host);
  await program.next();
  return {
    session,
    program,
    at,
    principal,
    invoked,
    accept,
    injectApproval: () => {
      inject = true;
    },
  };
}

test("inspection retains a settled permission receipt while its sibling awaits approval", async () => {
  const { session, principal } = await pendingApprovalBatch("permission-grant");
  await session.respondToInteraction(
    {
      interactionId: "approval-b",
      idempotencyKey: "ok",
      subjectRevision: 1,
      value: { optionId: "accept", data: { scope: "session" } },
    },
    { principal },
  );
  const { view } = await session.load();
  assert.equal(driveKernel(view).type, "wait-interaction");
  assert.equal(view.calls.b?.status, "settled");
  assert.equal(view.calls.a?.status, "requested");
  const messages = await projectSessionModelMessages(view);
  assert.deepEqual(
    messages.map((m) => m.role),
    ["assistant", "tool", "user"],
  );
  assert.match(JSON.stringify(messages.at(-1)), /Execution approval records/);
  const history = sessionModelHistory(view);
  const receipt = (await collectTranscript(history)).at(-1);
  assert.equal(receipt?.author, "host");
  assert.deepEqual(await collectTranscript(history, history.length, history.at(-1)!.turnId), [receipt]);
});

for (const sibling of ["none", "approval", "permission-grant"] as const)
  test("steering yields to accepted approval at the journal boundary, sibling=" + sibling, async () => {
    const { session, program, at, principal, invoked, accept, injectApproval } = await pendingApprovalBatch(sibling);
    const batch = sibling !== "none";
    if (batch) {
      await accept();
      assert.equal(driveKernel((await session.load()).view).type, "wait-interaction");
    } else injectApproval();
    await session.transition({ at, commitId: "steering" }, (view) =>
      admitTurnInput(view, {
        turnId: "turn-1",
        deliveryId: "steer",
        mode: "follow-up",
        principal,
        parts: [{ kind: "text", text: "change" }],
      }),
    );
    assert.equal(sessionCanProgress((await session.load()).view, "turn-1"), true);
    const boundary = await program.next();
    if (!batch) assert.equal(boundary.type, "recheck");
    else assert.equal((await session.load()).view.interactions["approval-b"]?.outcome, "withdrawn");
    assert.equal((await session.load()).view.deliveries.steer?.status, "admitted");
    await program.next();
    assert.deepEqual(invoked, ["a"]);
    assert.equal((await program.next()).action.type, "apply-steering");
    assert.equal((await session.load()).view.deliveries.steer?.status, "consumed");
  });

test("the same deferred provider call stays open across two local receipts and closes exactly once", async () => {
  const { session, writer, run, call, result, text } = await providerRound();
  for (const step of [0, 1]) {
    const callId = "local-" + step;
    const local = { type: "tool-call", toolCallId: callId, toolName: "write_file", input: {} };
    await run(step, step === 0 ? [call, local] : [local], true);
    await writer.settleCallWithoutExecution({
      callId,
      source: "journal-native",
      outcome: "completed",
      output: "ok",
      modelOutput: { type: "text", value: "ok" },
    });
    const { view } = await session.load();
    assert.deepEqual([...pendingProviderCallIds(view, "turn-1")], ["provider-tool"]);
    assert.deepEqual(driveKernel(view), { type: "invoke-model", turnId: "turn-1", stepNumber: step + 1 });
  }
  const closed = await run(2, [result, text]);
  assert.equal(pendingProviderCallIds(closed, "turn-1").size, 0);
  assert.equal(driveKernel(closed).type, "complete-turn");
  assert.equal(JSON.stringify(await projectSessionModelMessages(closed)).split("sdk output").length, 2);
});

test("a new artifact tool reaches the ordinary Call path once and forks without rerunning", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  const turnId = "turn-1";
  const toolCallId = "export";
  const input = { report: "costs" };
  const file = {
    file_id: "1".repeat(32),
    filename: "costs.csv",
    title: "costs.csv",
    media_type: "text/csv",
    workspace_path: "/workspace/costs.csv",
    updated: false,
    etag: '"' + "a".repeat(32) + '"',
  };
  let runs = 0;
  const report = defineAgentTool(
    "export_csv",
    tool({
      description: "Export the requested report.",
      inputSchema: z.object({ report: z.string() }),
      execute: async () => {
        runs++;
        return toolCompleted({ files: [file] });
      },
    }),
    { capability: "files", effect: "add", trust: "closed", execution: "inline", uiKind: "artifact" },
    { summary: "Export a report." },
  );
  const tools = manifestsToTools([report]);
  const writer = execution(session);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "open" }, (view) =>
    admitAndReceive(view, {
      turnId,
      delivery: {
        deliveryId: "open",
        principal: { type: "user", id: "owner" },
        parts: [{ kind: "text", text: "export" }],
      },
    }),
  );
  await writer.beginModelRun({ stepNumber: 0, modelId: "model", settingsRevision: 1 });
  await writer.recordModelRun(
    recordModelResult(
      "session",
      turnId,
      0,
      {
        content: [{ type: "tool-call", toolCallId, toolName: report.name, input }],
        finishReason: "tool-calls",
        response: { id: "generation", messages: [], modelId: "model", timestamp: new Date() },
        usage: compactionSampleUsage,
      } as ModelStepEvent,
      new ModelRunPreview(writer.modelRunId(0), () => {}),
      tools,
      [],
    ),
  );
  const driver = new TurnExecution(
    session,
    { turnId, attemptEpoch: 1 },
    programTestHost({
      async bindExecution() {
        return { execution: writer };
      },
      async modelTransport() {
        return assert.fail("unexpected model invocation");
      },
      async reconcileSyntheticEffect() {
        return assert.fail("unexpected reconciliation");
      },
      async planSyntheticCall(callId, scope) {
        const definition = tools[scope.view.calls[callId]!.capability.name]!;
        return {
          execution: { callId, action: {}, authority: {}, effectClass: "write", operationId: callId, policy: "policy" },
          decision: { type: "allow", policy: "write" },
          effectInput: input,
          async execute() {
            const output = await definition.execute!(input, { toolCallId: callId, messages: [], context: {} });
            const modelOutput = freezeToolResultOutput(
              await definition.toModelOutput!({ toolCallId: callId, input, output }),
            );
            return completedSettlement(callId, report.name, output, modelOutput);
          },
        };
      },
    }),
  );
  assert.equal((await driver.next()).action.type, "execute-calls");
  const { view } = await new StoredRuntimeSession("session", journal).load();
  assert.equal(view.calls[toolCallId]?.outcome, "completed");
  assert.equal(Object.keys(view.effects).length, 1);
  assert.equal(Object.keys(view.attempts).length, 1);
  assert.deepEqual(
    projectSessionUIMessages(view)
      .at(-1)!
      .parts.filter((p) => p.type === "data-file"),
    [{ type: "data-file", id: file.file_id, data: file }],
  );
  const dest = { file_id: "2".repeat(32), etag: '"' + "b".repeat(32) + '"' };
  const history = importedSessionHistory(view, "session", {
    through: turnId,
    attachmentRef: () => undefined,
    publication: () => dest,
  });
  const copied = history.at(-1)!.parts;
  const receipt = copied.find((p) => p.type === "tool");
  assert.deepEqual(receipt?.modelOutput, { type: "json", value: { files: [{ ...file, ...dest }] } });
  assert.doesNotMatch(JSON.stringify(copied), new RegExp(file.file_id));
  assert.equal(runs, 1);
});
