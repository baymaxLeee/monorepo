import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionEnvironment } from "../context/environment.js";
import type {
  AppendCommitResult,
  RuntimeSessionCommit,
  RuntimeSessionProjection,
  RuntimeSessionStore,
  RuntimeTurnAttemptRecord,
  RuntimeTurnAttemptSettlement,
} from "../execution/journal.js";
import { canonicalDigest } from "../protocol/canonical.js";
import { emptySessionView, foldLine } from "../protocol/session-projection/index.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { SessionExecution } from "./execution.js";
import { StoredRuntimeSession } from "./journal-session.js";
import { fact, transition } from "./machine/commit.js";
import { APPROVAL_SESSION_OPTION_ID } from "./machine/responses.js";
import { reviewNetworkConnection } from "./network-approval.js";

class MemoryStore implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly lines: RuntimeSessionCommit["line"][] = [];
  private readonly committed = new EventTarget();
  createSession(): void {}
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
  load(sessionId: string): Promise<RuntimeSessionProjection<SessionView>> {
    return Promise.resolve({ sessionId, position: this.view.position, view: structuredClone(this.view) });
  }
  async append(sessionId: string, expectedPosition: number, commit: RuntimeSessionCommit) {
    assert.equal(expectedPosition, this.view.position);
    this.lines.push(commit.line);
    foldLine(this.view, commit.line, this.view.position);
    this.committed.dispatchEvent(new Event("commit"));
    return { type: "committed" as const, projection: await this.load(sessionId) };
  }
  appendWithTurnAttempt(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _attempt: RuntimeTurnAttemptRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, position, commit);
  }
  appendWithTurnAttemptSettlement(
    sessionId: string,
    position: number,
    commit: RuntimeSessionCommit,
    _settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, position, commit);
  }
  appendForTurnAttempt(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
  appendAfterTurnAttemptInterruption(sessionId: string, position: number, commit: RuntimeSessionCommit) {
    return this.append(sessionId, position, commit);
  }
}

async function networkFixture(mode: "ask-for-approval" | "risk-based-approval") {
  const session = new StoredRuntimeSession("session", new MemoryStore());
  await session.transition({ at: "2026-12-05T00:00:00.000Z", commitId: "call" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "delivery", principal: { type: "user", id: "user" } }),
      fact("turn.started", { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null }),
      fact("delivery.consumed", { deliveryId: "delivery", turnId: "turn", parts: [] }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { modelRunId: "model", modelId: "model", attempt: 0 }),
      fact("call.requested", {
        callId: "call",
        owner: { modelRunId: "model" },
        capability: { kind: "tool", name: "bash" },
        input: { command: "curl https://example.com" },
        inputDigest: canonicalDigest({ command: "curl https://example.com" }),
        catalogRevision: "catalog",
        executionOwner: "runtime",
        ordinal: 0,
      }),
      fact("model.settled", { modelRunId: "model", outcome: "completed" }),
    ]),
  );
  const environment = {
    id: "environment",
    location: "local" as const,
    workspace: {
      root: "/workspace",
      access: "read-write" as const,
      isolation: "direct" as const,
      persistence: "host" as const,
      externalSources: "unavailable" as const,
    },
    network: { access: "restricted" as const, protocols: ["http" as const, "https" as const] },
    process: { shell: true, lifetime: "turn" as const, backgroundServices: "unsupported" as const },
    deliverables: "workspace-reference" as const,
    permissions: {
      profileId: ":workspace",
      enforcement: "managed" as const,
      authorizationMode: mode,
    },
  } satisfies ExecutionEnvironment;
  const execution = new SessionExecution(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    "policy",
    ":workspace",
    "workspace",
    mode,
    environment,
  );
  const input = {
    callId: "call",
    attemptId: execution.attemptId("call"),
    effectId: execution.effectId("call"),
    action: { toolName: "bash", input: { command: "curl https://example.com" } },
    authority: {
      toolName: "bash",
      permissionProfile: {
        type: "managed",
        fileSystem: { type: "restricted", entries: [] },
        network: { type: "managed", endpoints: [] },
      },
    },
    effectClass: "write" as const,
    operationId: "call",
    policy: "policy",
  };
  await execution.startCallExecution(input);
  await execution.claimCallEffect({ ...input, effectInput: input.action });
  const permit = await execution.permitCallExecution(input);
  const endpoint = { environmentId: "environment", protocol: "https" as const, host: "example.com", port: 443 };
  return { session, permit, endpoint, execution, input };
}

test("network review routes the exact running action and target to the automatic reviewer", async () => {
  const { session, permit, endpoint } = await networkFixture("risk-based-approval");
  const messages = [{ role: "user" as const, content: "Read the example site" }];
  for (const outcome of ["approve", "deny"] as const) {
    let calls = 0;
    const result = await reviewNetworkConnection(
      session,
      { turnId: "turn", attemptEpoch: 1 },
      permit,
      endpoint,
      AbortSignal.timeout(500),
      {
        messages,
        reviewer: {
          async review(request) {
            calls++;
            assert.equal(request.category, "network-access");
            assert.deepEqual(request.action.authority, endpoint);
            assert.equal(request.toolCallId, permit.callId);
            assert.deepEqual(request.messages, messages);
            return { outcome, reason: "test decision", riskLevel: "low", userAuthorization: "high" };
          },
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(result, outcome === "approve");
    assert.deepEqual((await session.load()).view.interactions, {});
  }
});

test("disconnecting the last socket cancels automatic review and a late approval grants nothing", async () => {
  const { session, permit, endpoint } = await networkFixture("risk-based-approval");
  const socket = new AbortController();
  let startReview!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    startReview = resolve;
  });
  let finishReview!: () => void;
  const released = new Promise<void>((resolve) => {
    finishReview = resolve;
  });
  const pending = reviewNetworkConnection(
    session,
    { turnId: "turn", attemptEpoch: 1 },
    permit,
    endpoint,
    socket.signal,
    {
      messages: [],
      reviewer: {
        async review(_request, signal) {
          assert.ok(signal);
          startReview(signal);
          await released;
          return { outcome: "approve", reason: "late", riskLevel: "low", userAuthorization: "high" };
        },
      },
    },
  );
  const reviewing = await started;
  socket.abort();
  assert.equal(await pending, false);
  assert.equal(reviewing.aborted, true);
  finishReview();
  const failure = await reviewNetworkConnection(
    session,
    { turnId: "turn", attemptEpoch: 1 },
    permit,
    endpoint,
    new AbortController().signal,
    {
      messages: [],
      reviewer: {
        async review() {
          throw new Error("review unavailable");
        },
      },
    },
  );
  assert.equal(failure, false);
  assert.deepEqual((await session.load()).view.interactions, {});
});

test("same-execution network requests share one Interaction and one session decision", async () => {
  const { session, permit, endpoint, execution, input } = await networkFixture("ask-for-approval");
  const first = reviewNetworkConnection(
    session,
    { turnId: "turn", attemptEpoch: 1 },
    permit,
    endpoint,
    new AbortController().signal,
    { messages: [] },
  );
  const second = reviewNetworkConnection(
    session,
    { turnId: "turn", attemptEpoch: 1 },
    permit,
    endpoint,
    new AbortController().signal,
    { messages: [] },
  );
  let interactionId: string | undefined;
  for (let tries = 0; tries < 20 && !interactionId; tries++) {
    interactionId = Object.values((await session.load()).view.interactions)[0]?.interactionId;
    if (!interactionId)
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
  }
  assert.ok(interactionId);
  await session.respondToInteraction(
    {
      interactionId,
      subjectRevision: 1,
      idempotencyKey: "network-session",
      value: { optionId: APPROVAL_SESSION_OPTION_ID },
    },
    { principal: { type: "user", id: "user" } },
  );
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(Object.keys((await session.load()).view.interactions).length, 1);
  assert.equal(
    await reviewNetworkConnection(
      session,
      { turnId: "turn", attemptEpoch: 1 },
      permit,
      endpoint,
      new AbortController().signal,
      { messages: [] },
    ),
    true,
  );
  await execution.settleCallExecution({
    callId: "call",
    attemptId: input.attemptId,
    effectId: input.effectId,
    outcome: "completed",
    output: {},
    modelOutput: { type: "json", value: {} },
  });
  await assert.rejects(
    reviewNetworkConnection(
      session,
      { turnId: "turn", attemptEpoch: 1 },
      permit,
      endpoint,
      new AbortController().signal,
      { messages: [] },
    ),
    /no longer belongs to a running/,
  );
});
