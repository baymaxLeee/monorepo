import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExecutionEnvironment } from "../context/environment.js";
import { canonicalDigest } from "../protocol/canonical.js";
import { emptySessionView, foldLine } from "../protocol/session-projection/index.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { SessionExecution } from "../session/execution.js";
import { StoredRuntimeSession } from "../session/journal-session.js";
import { approvalBinding, approvedClearance } from "../session/machine/clearance.js";
import { fact, transition } from "../session/machine/commit.js";
import { modelRunSettledFacts } from "../session/machine/facts.js";
import {
  admitAndSettleResponse,
  canonicalApprovalRequest,
  interactionResponseBinding,
} from "../session/machine/responses.js";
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
} from "./journal.js";

const testEnvironment: ExecutionEnvironment = {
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
};

class MemoryJournal implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();
  readonly appended: RuntimeSessionCommit[] = [];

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
    this.appended.push(commit);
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

test("policy review ContextChange settles atomically with its Call policy decision", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  const callInput = { command: "publish" };
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "reviewed-call" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "test-model", modelRunId: "model" }),
      fact("call.requested", {
        callId: "call",
        capability: { kind: "tool", name: "publish" },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input: callInput,
        inputDigest: canonicalDigest(callInput),
        ordinal: 0,
        owner: { modelRunId: "model" },
      }),
      ...modelRunSettledFacts({ modelRunId: "model", outcome: "completed" }),
      fact("context.started", { changeId: "review", kind: "policy-review", turnId: "turn" }),
      fact("model.requested", {
        modelRunId: "review:model:0",
        owner: { changeId: "review" },
        settingsRevision: 1,
      }),
      fact("model.started", { attempt: 0, modelId: "reviewer", modelRunId: "review:model:0" }),
      ...modelRunSettledFacts({ modelRunId: "review:model:0", outcome: "completed" }),
    ]),
  );
  const execution = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    "sandbox",
    "workspace",
    "ask-for-approval",
    testEnvironment,
  );

  await execution.planCallExecution({
    action: callInput,
    authority: { publish: true },
    callId: "call",
    effectClass: "write",
    operationId: "call",
    policy: "policy",
    policyReviewChangeId: "review",
    decision: { type: "allow", policy: "risk-based" },
    at: "2026-12-02T00:00:01.000Z",
  });

  const committedTypes = journal.appended.at(-1)?.line.facts.map((entry) => entry.type);
  assert.ok(committedTypes?.includes("attempt.started"));
  assert.ok(committedTypes?.includes("context.settled"));
  assert.equal((await session.load()).view.contextChanges.review?.status, "settled");
});

function approvalInteractionFacts(subjectRevision: number) {
  const input = { path: "note.txt" };
  const authority = { write: ["note.txt"] };
  const inputDigest = canonicalDigest(input);
  return [
    fact("session.started", {}),
    fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
    fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" }),
    fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "test-model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "write_file" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest,
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      approvalBinding: approvalBinding({
        action: input,
        authorityDigest: canonicalDigest(authority),
        callId: "call",
        inputDigest,
        policyRevision: "policy",
      }),
      approvalPlan: {
        version: "codex-execution-plan-v3",
            executionContractRevision: "codex-execution-contract-v1",
        sessionId: "session",
        turnId: "turn",
        modelRunId: "model",
        callId: "call",
        tool: { name: "write_file", catalogRevision: "catalog" },
        inputDigest,
        action: input,
        actionDigest: canonicalDigest(input),
        authority,
        authorityDigest: canonicalDigest(authority),
        policyRevision: "policy",
        sandboxProfile: "workspace-write",
        workspaceGeneration: "1",
        hostCapabilityDigest: canonicalDigest({
          catalogRevision: "catalog",
          policyRevision: "policy",
          sandboxProfile: "workspace-write",
          workspaceGeneration: "1",
        }),
        effectClass: "write",
        operationId: "call",
        authorizationMode: "ask-for-approval",
        environment: JSON.parse(JSON.stringify(testEnvironment)),
      },
      interactionId: "approval",
      request: canonicalApprovalRequest("Allow write?"),
      subject: { callId: "call" },
      subjectRevision,
    }),
  ];
}

test("SessionExecution owns ModelRun, Call, Attempt and Effect lifecycle", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      {
        data: { cause: { policy: "test" }, follows: null, turnId: "turn" },
        type: "turn.started",
      },
    ]),
  );
  const execution = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    "workspace-write",
    "1",
    "ask-for-approval",
    testEnvironment,
  );
  await execution.beginModelRun({
    at: "2026-12-02T00:00:01.000Z",
    modelId: "model",
    settingsRevision: 1,
    stepNumber: 0,
  });
  const call = { callId: "call", input: { path: "note.txt" }, name: "write_file", ordinal: 0 };
  await execution.ensureCall({ ...call, at: "2026-12-02T00:00:02.000Z", stepNumber: 0 });
  await execution.startCallExecution({
    ...call,
    action: call.input,
    at: "2026-12-02T00:00:03.000Z",
    authority: { write: ["note.txt"] },
    effectClass: "write",
    operationId: call.callId,
    policy: "policy",
  });
  assert.equal(
    (
      await execution.claimCallEffect({
        ...call,
        action: call.input,
        at: "2026-12-02T00:00:04.000Z",
        authority: { write: ["note.txt"] },
        effectClass: "write",
        effectInput: call.input,
        operationId: call.callId,
        policy: "policy",
      })
    ).type,
    "claimed",
  );
  await execution.settleCallExecution({
    at: "2026-12-02T00:00:05.000Z",
    callId: call.callId,
    outcome: "completed",
    output: { ok: true },
    modelOutput: { type: "json", value: { ok: true } },
  });
  await execution.recordModelRun({
    at: "2026-12-02T00:00:06.000Z",
    finishReason: "stop",
    outcome: "completed",
    parts: [
      {
        type: "content",
        content: { kind: "text", ordinal: 1, partId: "answer", phase: "reply", value: "done" },
      },
    ],
    stepNumber: 0,
    usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 2, outputTokens: 1 },
  });

  const view = (await session.load()).view;
  assert.equal(view.modelRuns[execution.modelRunId(0)]?.outcome, "completed");
  assert.equal(view.calls[call.callId]?.outcome, "completed");
  assert.equal(view.attempts[execution.attemptId(call.callId)]?.outcome, "completed");
  assert.equal(view.effects[execution.effectId(call.callId)]?.outcome, "completed");
  assert.equal(view.contentParts.answer?.value, "done");
});

test("a replacement physical attempt resumes the same logical ModelRun identity", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    ]),
  );
  const first = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    "workspace-write",
    "1",
    "ask-for-approval",
    testEnvironment,
  );
  await first.beginModelRun({
    at: "2026-12-02T00:00:01.000Z",
    modelId: "model",
    settingsRevision: 1,
    stepNumber: 0,
  });
  const replacement = new SessionExecution(
    session.forTurnAttempt("turn", 2),
    "turn",
    2,
    "catalog",
    "policy",
    "workspace-write",
    "1",
    "ask-for-approval",
    testEnvironment,
  );
  assert.equal(first.modelRunId(0), replacement.modelRunId(0));
  await replacement.resumeModelRun({
    at: "2026-12-02T00:00:02.000Z",
    attempt: 1,
    error: { code: "MODEL_ATTEMPT_INTERRUPTED", message: "physical owner disappeared" },
    modelId: "model",
    modelRunId: first.modelRunId(0),
  });

  const run = (await session.load()).view.modelRuns[first.modelRunId(0)];
  assert.equal(run?.status, "running");
  assert.equal(run?.attempt, 1);
  assert.equal(Object.keys((await session.load()).view.modelRuns).length, 1);
});

test("RuntimeSession owns structured Interaction response identity, decision, and replay", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "interaction" }, () =>
    transition(approvalInteractionFacts(2)),
  );
  const binding = interactionResponseBinding("session", {
    interactionId: "approval",
    subjectRevision: 2,
  });
  assert.deepEqual(binding, interactionResponseBinding("session", binding));
  const command = {
    ...binding,
    value: { optionId: "accept" },
  } as const;
  const first = await session.respondToInteraction(
    command,
    { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    "2026-12-02T00:00:01.000Z",
  );
  assert.equal(first.type, "committed");
  const view = (await session.load()).view;
  const response = Object.values(view.responses)[0];
  assert.equal(response?.outcome, "applied");
  assert.equal(view.interactions.approval?.outcome, "accepted");
  assert.equal(view.deliveries[response!.deliveryId]?.principal?.id, "user");

  const replay = await session.respondToInteraction(
    command,
    { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    "2026-12-02T00:00:01.000Z",
  );
  assert.deepEqual(replay, { type: "replayed", replayOf: response!.responseId });
  assert.equal(Object.keys((await session.load()).view.responses).length, 1);
});

test("RuntimeSession rejects an approval value that has no canonical disposition", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "interaction" }, () =>
    transition(approvalInteractionFacts(1)),
  );
  await assert.rejects(
    session.respondToInteraction(
      {
        idempotencyKey: "invalid-click",
        interactionId: "approval",
        subjectRevision: 1,
        value: { optionId: "invented" },
      },
      { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    ),
    /canonical accept or decline/,
  );
  assert.equal(Object.keys((await session.load()).view.responses).length, 0);
});

test("an approval cannot be bypassed and its accepted Call effect replays without re-execution", async () => {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      {
        data: { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" },
        type: "turn.started",
      },
    ]),
  );
  const execution = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    "workspace-write",
    "1",
    "ask-for-approval",
    testEnvironment,
  );
  await execution.beginModelRun({
    at: "2026-12-02T00:00:01.000Z",
    modelId: "model",
    settingsRevision: 1,
    stepNumber: 0,
  });
  const call = { callId: "call", input: { path: "note.txt" }, name: "write_file", ordinal: 0 };
  const authority = { write: ["note.txt"] };
  await execution.recordModelRun({
    at: "2026-12-02T00:00:02.000Z",
    finishReason: "tool-calls",
    outcome: "completed",
    parts: [{ type: "call", call }],
    stepNumber: 0,
  });
  const executionInput = {
    action: call.input,
    authority,
    callId: call.callId,
    effectClass: "write" as const,
    operationId: call.callId,
    policy: "policy",
  };
  const approvalDecision = {
    type: "approval" as const,
    interactionId: "approval",
    subjectRevision: 1,
    request: canonicalApprovalRequest("Allow write_file?"),
  };

  await execution.planCallExecution({
    ...executionInput,
    at: "2026-12-02T00:00:03.000Z",
    decision: approvalDecision,
  });
  assert.equal(Object.keys((await session.load()).view.attempts).length, 0);

  await session.respondToInteraction(
    {
      idempotencyKey: "approval-click",
      interactionId: "approval",
      subjectRevision: 1,
      value: { optionId: "accept" },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    "2026-12-02T00:00:04.000Z",
  );
  const acceptedApproval = (await session.load()).view.interactions.approval;
  assert.equal(acceptedApproval?.status, "settled");
  assert.equal(acceptedApproval?.outcome, "accepted");
  assert.equal(acceptedApproval?.origin, undefined);
  assert.ok(acceptedApproval?.cause && "responseId" in acceptedApproval.cause);
  const acceptedResponse =
    acceptedApproval?.cause && "responseId" in acceptedApproval.cause
      ? (await session.load()).view.responses[acceptedApproval.cause.responseId]
      : undefined;
  assert.equal(acceptedResponse?.outcome, "applied");
  assert.equal(acceptedResponse?.subjectRevision, acceptedApproval?.subjectRevision);
  const expectedBinding = approvalBinding({
    action: executionInput.action,
    authorityDigest: canonicalDigest(executionInput.authority),
    callId: executionInput.callId,
    inputDigest: canonicalDigest(call.input),
    policyRevision: "policy",
  });
  assert.deepEqual(acceptedApproval?.approvalBinding, expectedBinding);
  assert.ok(approvedClearance((await session.load()).view, expectedBinding));
  await assert.doesNotReject(() =>
    execution.planCallExecution({
      ...executionInput,
      at: "2026-12-02T00:00:05.000Z",
      decision: approvalDecision,
    }),
  );
  assert.equal(
    (
      await execution.claimCallEffect({
        ...executionInput,
        at: "2026-12-02T00:00:06.000Z",
        effectInput: call.input,
      })
    ).type,
    "claimed",
  );
  await execution.settleCallExecution({
    at: "2026-12-02T00:00:07.000Z",
    callId: call.callId,
    modelOutput: { type: "json", value: { ok: true } },
    outcome: "completed",
    output: { ok: true },
  });

  await assert.doesNotReject(() =>
    execution.planCallExecution({
      ...executionInput,
      at: "2026-12-02T00:00:08.000Z",
      decision: approvalDecision,
    }),
  );
  assert.deepEqual(
    await execution.claimCallEffect({
      ...executionInput,
      at: "2026-12-02T00:00:09.000Z",
      effectInput: call.input,
    }),
    {
      effectId: execution.effectId(call.callId),
      error: undefined,
      outcome: "completed",
      result: { ok: true },
      type: "replay",
    },
  );
  const view = (await session.load()).view;
  assert.equal(Object.values(view.attempts).filter((attempt) => attempt.callId === call.callId).length, 1);
  assert.equal(Object.values(view.effects).filter((effect) => effect.callId === call.callId).length, 1);
});
