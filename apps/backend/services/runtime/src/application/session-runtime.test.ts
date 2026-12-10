import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canonicalDigest,
  emptySessionView,
  fact,
  foldLine,
  RuntimeSession,
  SessionExecution,
  RuntimeInteractionResponseStaleError,
  RuntimeSessionPositionConflictError,
  StoredRuntimeSession,
  toCommitLine,
  transition,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeSessionJournal,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type RuntimeSessionProjection,
  type SessionView,
} from "@repo/agent-runtime";

import {
  admitSessionInteractionResponse,
  projectInteractionBindings,
  projectSessionUiMessages,
} from "./session-runtime.js";

function approvalFacts() {
  const action = { path: "note.md" };
  const authority = { write: ["note.md"] };
  return [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "test-model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "write_file" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input: { path: "note.md" },
      inputDigest: canonicalDigest({ path: "note.md" }),
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      approvalBinding: {
        actionDigest: canonicalDigest(action),
        authorityDigest: canonicalDigest(authority),
        callId: "call",
        inputDigest: canonicalDigest(action),
        policyRevision: "policy",
      },
      approvalPlan: {
        version: "codex-execution-plan-v3",
        executionContractRevision: "codex-execution-contract-v1",
        sessionId: "session",
        turnId: "turn",
        modelRunId: "model",
        callId: "call",
        tool: { name: "write_file", catalogRevision: "catalog" },
        inputDigest: canonicalDigest(action),
        action,
        actionDigest: canonicalDigest(action),
        authority,
        authorityDigest: canonicalDigest(authority),
        policyRevision: "policy",
        sandboxProfile: "workspace-write",
        workspaceGeneration: "1",
        hostCapabilityDigest: "capability",
        effectClass: "write",
        operationId: "call",
        authorizationMode: "ask-for-approval",
        environment: {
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
          permissions: {
            profileId: "workspace-write",
            enforcement: "managed",
            authorizationMode: "ask-for-approval",
          },
        },
      },
      interactionId: "approval",
      audience: { principals: [{ id: "user", type: "user" }] },
      request: {
        display: "confirmation",
        kind: "approval",
        options: [
          { id: "accept", label: "Allow" },
          { id: "approve-for-session", label: "Allow for session" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow write_file?",
      },
      subject: { callId: "call" },
      subjectRevision: 3,
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ];
}

function approvalView() {
  const view = emptySessionView();
  foldLine(view, toCommitLine(transition(approvalFacts()), "2026-12-02T00:00:00.000Z"), 0);
  return view;
}

class MemoryJournal implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();
  readonly attempts: RuntimeTurnAttemptRecord[] = [];

  async createSession(): Promise<void> {}

  async appendSettings(_sessionId: string, expectedRevision: number): Promise<number> {
    return expectedRevision + 1;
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
    if (result.type === "committed") this.attempts.push(structuredClone(attempt));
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

  async appendWithTurnAttemptSettlement(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    _settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }
}

async function approvalSession(sessionId: string) {
  const session = new RuntimeSession(sessionId, new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "waiting" }, () => transition(approvalFacts()));
  const projection = await session.load();
  const [binding] = projectInteractionBindings(sessionId, projection.view);
  assert.ok(binding);
  return { binding, session };
}

async function storedApprovalSession(sessionId: string) {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession(sessionId, journal);
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "waiting" }, () => transition(approvalFacts()));
  const [binding] = projectInteractionBindings(sessionId, (await session.load()).view);
  assert.ok(binding);
  return { binding, journal, session };
}

test("Interaction response atomically admits one replacement attempt and replays concurrent duplicates", async () => {
  const { binding, journal, session } = await storedApprovalSession("atomic-response-session");
  const command = {
    interactionId: binding.interaction_id,
    subjectRevision: binding.subject_revision,
    idempotencyKey: binding.idempotency_key,
    value: { optionId: "accept" },
  } as const;
  let epoch = 1;
  const respond = () =>
    admitSessionInteractionResponse({
      command,
      delivery: { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
      session,
      selectOwner: ({ turnId, position }) => ({
        attemptEpoch: epoch++,
        historyRevision: position,
        nextSettingsRevision: 1,
        operation: "interaction-response",
        ownerToken: `owner-${epoch}`,
        settingsRevision: 1,
        startedAt: "2026-12-02T00:00:01.000Z",
        status: "running",
        turnId,
        workspaceGeneration: String(epoch),
      }),
    });

  const [first, duplicate] = await Promise.all([respond(), respond()]);
  assert.deepEqual([first.admitted, duplicate.admitted].sort(), [false, true]);
  assert.equal(journal.attempts.length, 1);
  assert.equal(journal.attempts[0]?.turnId, "turn");
  assert.equal(journal.attempts[0]?.operation, "interaction-response");
  assert.equal(first.responsePosition, duplicate.responsePosition);
  assert.equal(journal.attempts[0]?.historyRevision, first.responsePosition);
  assert.equal(Object.keys((await session.load()).view.responses).length, 1);
});

test("Interaction response resumes a live physical owner without creating a replacement attempt", async () => {
  const { binding, journal, session } = await storedApprovalSession("live-response-session");
  const result = await admitSessionInteractionResponse({
    command: {
      interactionId: binding.interaction_id,
      subjectRevision: binding.subject_revision,
      idempotencyKey: binding.idempotency_key,
      value: { optionId: "accept" },
    },
    delivery: { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    session,
    selectOwner: ({ turnId }) => ({ turnId, attemptEpoch: 1 }),
  });

  assert.equal(result.admitted, true);
  assert.equal(result.token, null);
  assert.equal(journal.attempts.length, 0);
  assert.equal((await session.load()).view.interactions.approval?.outcome, "accepted");
});

test("a refused responder leaves approval open without acquiring a physical owner or consuming the user response key", async () => {
  const { binding, journal, session } = await storedApprovalSession("responder-fence");
  const command = {
    interactionId: "approval",
    subjectRevision: binding.subject_revision,
    idempotencyKey: binding.idempotency_key,
    value: { optionId: "accept" },
  };
  const attempt = {
    turnId: "turn",
    attemptEpoch: 1,
    operation: "interaction-response" as const,
    ownerToken: "owner",
    historyRevision: 1,
    settingsRevision: 1,
    nextSettingsRevision: 1,
    workspaceGeneration: "1",
    status: "running" as const,
    startedAt: "2026-12-02T00:00:01.000Z",
  };
  const denied = { principal: { type: "user", id: "outsider" } };
  await session.respondToInteractionWithTurnAttempt(command, denied, attempt);
  const view = (await session.load()).view;
  assert.equal(view.interactions.approval?.status, "open");
  assert.equal(Object.values(view.responses)[0]?.outcome, "refused");
  assert.equal(journal.attempts.length, 0);
  assert.equal((await session.respondToInteractionWithTurnAttempt(command, denied, attempt)).type, "replayed");
  await session.respondToInteractionWithTurnAttempt(command, { principal: { type: "user", id: "user" } }, attempt);
  assert.equal((await session.load()).view.interactions.approval?.outcome, "accepted");
  const late = await session.respondToInteractionWithTurnAttempt(
    { ...command, idempotencyKey: "later" },
    denied,
    attempt,
  );
  assert.equal(late.settledInteraction, false);
  assert.equal(late.response.outcome, "refused");
  assert.equal(journal.attempts.length, 1);
});

test("stale Interaction response has no replacement attempt side effect", async () => {
  const { binding, journal, session } = await storedApprovalSession("stale-response-session");
  await assert.rejects(
    admitSessionInteractionResponse({
      command: {
        interactionId: binding.interaction_id,
        subjectRevision: binding.subject_revision + 1,
        idempotencyKey: "stale",
        value: { optionId: "accept" },
      },
      delivery: { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
      session,
      selectOwner: ({ turnId, position }) => ({
        attemptEpoch: 1,
        historyRevision: position,
        nextSettingsRevision: 1,
        operation: "interaction-response",
        ownerToken: "stale-owner",
        settingsRevision: 1,
        startedAt: "2026-12-02T00:00:01.000Z",
        status: "running",
        turnId,
        workspaceGeneration: "1",
      }),
    }),
    RuntimeInteractionResponseStaleError,
  );
  assert.equal(journal.attempts.length, 0);
  assert.equal(Object.keys((await session.load()).view.responses).length, 0);
});

test("Cloud projection publishes one exact Interaction binding for the rendered tool", async () => {
  const view = approvalView();
  const first = projectInteractionBindings("session", view);
  const second = projectInteractionBindings("session", view);
  assert.deepEqual(first, second);
  assert.deepEqual(first, [
    {
      source_session_id: "session",
      approval_options: {
        accept_option_id: "accept",
        decline_option_id: "decline",
        session_option_id: "approve-for-session",
      },
      assistant_message_id: "turn",
      idempotency_key: first[0]?.idempotency_key,
      interaction_id: "approval",
      request: {
        display: "confirmation",
        kind: "approval",
        options: [
          { id: "accept", label: "Allow" },
          { id: "approve-for-session", label: "Allow for session" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow write_file?",
      },
      status: "open",
      subject_revision: 3,
      tool_call_id: "call",
    },
  ]);
  assert.ok(first[0]?.idempotency_key);

  const messages = await projectSessionUiMessages("session", view);
  const tool = messages
    .flatMap((message) => message.parts)
    .find((part) => "toolCallId" in part && part.toolCallId === "call");
  assert.deepEqual(tool, {
    approval: { id: "approval", requestReason: "Allow write_file?" },
    input: { path: "note.md" },
    state: "approval-requested",
    toolCallId: "call",
    toolMetadata: { agent: { execution: "runtime" } },
    type: "tool-write_file",
  });
});

test("Interaction responses accept, replay duplicates, and settle stale retries without UIMessage continuation", async () => {
  const { binding, session } = await approvalSession("accept-session");
  const command = {
    interactionId: binding.interaction_id,
    subjectRevision: binding.subject_revision,
    idempotencyKey: binding.idempotency_key,
    value: { optionId: "accept" },
  } as const;
  const delivery = { principal: { id: "user", type: "user" as const }, source: { channel: "chat" } };

  const accepted = await session.respondToInteraction(command, delivery, "2026-12-02T00:00:01.000Z");
  assert.equal(accepted.type, "committed");
  let view = (await session.load()).view;
  assert.equal(view.interactions.approval?.outcome, "accepted");
  assert.equal(Object.values(view.responses)[0]?.outcome, "applied");
  assert.equal(Object.values(view.deliveries)[0]?.outcome, "applied");

  const duplicate = await session.respondToInteraction(command, delivery, "2026-12-02T00:00:01.000Z");
  assert.equal(duplicate.type, "replayed");
  view = (await session.load()).view;
  assert.equal(Object.keys(view.responses).length, 1);
  assert.equal(Object.keys(view.deliveries).length, 1);

  await session.respondToInteraction(
    { ...command, idempotencyKey: "stale-response" },
    delivery,
    "2026-12-02T00:00:02.000Z",
  );
  view = (await session.load()).view;
  const stale = Object.values(view.responses).find((response) => response.outcome === "stale");
  assert.equal(stale?.outcome, "stale");
  assert.equal(view.deliveries[stale!.deliveryId]?.outcome, "ignored");
  assert.equal(view.interactions.approval?.outcome, "accepted");
});

test("declining an approval produces one refused response and one model-visible denied Call", async () => {
  const { binding, session } = await approvalSession("decline-session");
  await session.respondToInteraction(
    {
      interactionId: binding.interaction_id,
      subjectRevision: binding.subject_revision,
      idempotencyKey: binding.idempotency_key,
      value: { optionId: "decline" },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "chat" } },
    "2026-12-02T00:00:01.000Z",
  );

  const view = (await session.load()).view;
  assert.equal(view.interactions.approval?.outcome, "declined");
  assert.equal(Object.values(view.responses)[0]?.outcome, "refused");
  assert.equal(view.calls.call?.outcome, "rejected");
  const messages = await projectSessionUiMessages("session", view);
  const tool = messages.flatMap((message) => message.parts).find((part) => "toolCallId" in part);
  assert.equal(tool && "state" in tool ? tool.state : undefined, "output-denied");
});

test("Cloud Session execution claims a Call Effect once and requires reconciliation until it settles", async () => {
  const session = new StoredRuntimeSession("effect-session", new MemoryJournal());
  await session.transition({ at: "2026-12-02T00:00:00.000Z", commitId: "turn" }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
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
      permissions: { profileId: "workspace-write", enforcement: "managed", authorizationMode: "ask-for-approval" },
    },
  );
  await execution.beginModelRun({
    at: "2026-12-02T00:00:01.000Z",
    modelId: "model",
    settingsRevision: 1,
    stepNumber: 0,
  });
  const call = { callId: "call", input: { path: "note.md" }, name: "write_file", ordinal: 0 };
  await execution.ensureCall({ ...call, at: "2026-12-02T00:00:02.000Z", stepNumber: 0 });
  await execution.ensureCall({ ...call, at: "2026-12-02T00:00:02.000Z", stepNumber: 0 });
  const input = {
    action: call.input,
    authority: { write: ["note.md"] },
    callId: call.callId,
    effectClass: "write" as const,
    effectInput: call.input,
    operationId: call.callId,
    policy: "policy",
  };
  await execution.startCallExecution({ ...input, at: "2026-12-02T00:00:03.000Z" });
  assert.equal((await execution.claimCallEffect({ ...input, at: "2026-12-02T00:00:04.000Z" })).type, "claimed");
  assert.deepEqual(await execution.claimCallEffect({ ...input, at: "2026-12-02T00:00:05.000Z" }), {
    effectId: execution.effectId(call.callId),
    type: "reconcile",
  });
  await execution.settleCallExecution({
    at: "2026-12-02T00:00:06.000Z",
    callId: call.callId,
    modelOutput: { type: "json", value: { ok: true } },
    outcome: "completed",
    output: { ok: true },
  });
  await execution.startCallExecution({ ...input, at: "2026-12-02T00:00:07.000Z" });
  assert.equal((await execution.claimCallEffect({ ...input, at: "2026-12-02T00:00:08.000Z" })).type, "replay");

  const view = (await session.load()).view;
  assert.equal(Object.keys(view.calls).length, 1);
  assert.equal(Object.values(view.attempts).filter((attempt) => attempt.callId === call.callId).length, 1);
  assert.equal(Object.values(view.effects).filter((effect) => effect.callId === call.callId).length, 1);
  assert.equal(view.calls.call?.outcome, "completed");
});
