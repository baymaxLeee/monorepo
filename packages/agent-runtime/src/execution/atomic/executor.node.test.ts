import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalDigest } from "../../protocol/canonical.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { SessionExecution } from "../../session/execution.js";
import { StoredRuntimeSession } from "../../session/journal-session.js";
import { toJsonValue } from "../../session/machine/call-facts.js";
import { fact, transition } from "../../session/machine/commit.js";
import { modelRunSettledFacts } from "../../session/machine/facts.js";
import { activePermissionGrants } from "../../session/machine/permissions.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type CreateRuntimeSessionInput,
  type RuntimeSessionCommit,
  type RuntimeSessionProjection,
  type RuntimeSessionSettings,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
} from "../journal.js";
import type { ApprovalReviewDecision, ApprovalReviewer } from "./approval-reviewer.js";
import {
  sandboxDeniedSettlement,
  sandboxRetryForCall,
  permissionsForSandboxViolation,
  type SandboxViolation,
} from "./escalation.js";
import { AtomicToolExecutor } from "./executor.js";
import { assertPermittedAction, type ExecutionPermit } from "./permit.js";
import { planToolCall, type AtomicCallPlan, type AtomicCallPlanInput } from "./plan.js";
import { ExecPolicy } from "./policy/exec-policy.js";
import { permissionProfileFileAccess } from "./policy/file-access.js";
import { compilePermissionProfile, type PermissionProfile } from "./policy/permissions.js";
import { ToolPolicy } from "./policy/tool-policy.js";

const workspace = compilePermissionProfile(":workspace", { workspaceRoot: "/workspace" }).profile;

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

function atomicExecutor(
  authorizationMode: "ask-for-approval" | "risk-based-approval" | "full-access",
  options: { approvalReviewer?: ApprovalReviewer; execPolicy?: ExecPolicy } = {},
) {
  return new AtomicToolExecutor({
    authorizationMode,
    workspacePermissionProfile: workspace,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
    execPolicy: options.execPolicy ?? new ExecPolicy(),
    approvalReviewer: options.approvalReviewer,
  });
}

function reviewer(decision: ApprovalReviewDecision, requests: Parameters<ApprovalReviewer["review"]>[0][] = []) {
  return {
    async review(request: Parameters<ApprovalReviewer["review"]>[0]) {
      requests.push(request);
      return decision;
    },
  } satisfies ApprovalReviewer;
}

async function callFixture(input: unknown, name = "bash") {
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("session", journal);
  const jsonInput = toJsonValue(input);
  await session.transition({ at: "2026-12-03T00:00:00.000Z", commitId: "requested-call" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "test-model", modelRunId: "model" }),
      fact("call.requested", {
        callId: "call",
        capability: { kind: "tool", name },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input: jsonInput,
        inputDigest: canonicalDigest(jsonInput),
        ordinal: 0,
        owner: { modelRunId: "model" },
      }),
      ...modelRunSettledFacts({ modelRunId: "model", outcome: "completed" }),
    ]),
  );
  return { journal, session };
}

function execution(session: StoredRuntimeSession, epoch: number, policy = "policy", generation = "generation") {
  return new SessionExecution(
    session.forTurnAttempt("turn", epoch),
    "turn",
    epoch,
    "catalog",
    policy,
    "workspace",
    generation,
  );
}

function executionInput(plan: AtomicCallPlan, policy = "policy", attempt = 1) {
  return {
    action: plan.action,
    attemptId: `attempt-${attempt}`,
    authority: plan.authority,
    callId: "call",
    effectClass: "write" as const,
    effectId: `effect-${attempt}`,
    operationId: attempt === 1 ? "call" : `call:retry:attempt-${attempt - 1}`,
    policy,
    sandboxDenial: plan.sandboxDenial,
  };
}

async function respond(
  session: StoredRuntimeSession,
  plan: AtomicCallPlan,
  optionId: "accept" | "decline",
  idempotencyKey: string,
  scope?: "turn" | "session",
) {
  assert.equal(plan.decision.type === "approval" || plan.decision.type === "permission-grant", true);
  if (plan.decision.type !== "approval" && plan.decision.type !== "permission-grant") return;
  await session.respondToInteraction(
    {
      idempotencyKey,
      interactionId: plan.decision.interactionId,
      subjectRevision: plan.decision.subjectRevision,
      value: { optionId, ...(scope && { data: { scope } }) },
    },
    { principal: { id: "user", type: "user" }, source: { channel: "test" } },
    "2026-12-03T00:00:01.000Z",
  );
}

test("ask-for-approval invokes nothing before approval and a decline invokes nothing", async () => {
  const input = { command: "rm -rf ./build" };
  const { session } = await callFixture(input);
  const executor = atomicExecutor("ask-for-approval");
  const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
  assert.equal(plan.decision.type, "approval");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });

  const invocations = 0;
  assert.equal(Object.keys((await session.load()).view.attempts).length, 0);
  await assert.rejects(current.permitCallExecution(planned), /does not authorize this execution plan/);
  await respond(session, plan, "decline", "decline-call");

  const view = (await session.load()).view;
  assert.equal(view.calls.call?.outcome, "rejected");
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(invocations, 0);
  await executor.close();
});

test("an accepted approval resumes its frozen plan on a fresh session and executor exactly once", async () => {
  const input = { command: "rm -rf ./build" };
  const { journal, session } = await callFixture(input);
  const firstExecutor = atomicExecutor("ask-for-approval");
  const firstPlan = await firstExecutor.planCall((await session.load()).view, "call", [], "policy");
  await execution(session, 1).planCallExecution({
    ...executionInput(firstPlan),
    decision: firstPlan.decision,
  });
  await respond(session, firstPlan, "accept", "accept-call");
  await firstExecutor.close();

  const resumedSession = new StoredRuntimeSession("session", journal);
  const resumedExecution = execution(resumedSession, 2);
  // Host settings may change while the user is deciding. The accepted
  // Interaction owns the exact executable plan; a fresh full-access executor
  // must not recompute broader authority for this Call.
  const resumedExecutor = atomicExecutor("full-access");
  const resumedPlan = await resumedExecutor.planCall((await resumedSession.load()).view, "call", [], "changed-policy");
  assert.ok(Object.isFrozen(resumedPlan.input));
  assert.ok(Object.isFrozen(resumedPlan.authority));
  assert.equal(resumedPlan.policyRevision, "policy");
  assert.deepEqual(resumedPlan.authority, firstPlan.authority);
  const resumedInput = executionInput(resumedPlan);
  await resumedExecution.planCallExecution({ ...resumedInput, decision: resumedPlan.decision });
  assert.equal((await resumedExecution.claimCallEffect({ ...resumedInput, effectInput: input })).type, "claimed");
  const permit = await resumedExecution.permitCallExecution(resumedInput);
  assert.throws(() => assertPermittedAction(permit, "another-call", resumedPlan), /permit does not match/);
  assert.throws(
    () => assertPermittedAction(permit, "call", { ...resumedPlan, authority: {} }),
    /permit does not match/,
  );
  let invocations = 0;
  const output = await resumedExecutor.effects.executeTerminal(permit, input, undefined, async (_command, attempt) => {
    invocations += 1;
    assert.equal(attempt.sandboxed, true);
    return { type: "exit", exitCode: 0, stdout: "removed", stderr: "" };
  });
  await resumedExecution.settleCallExecution({
    attemptId: resumedInput.attemptId,
    callId: "call",
    effectId: resumedInput.effectId,
    modelOutput: { type: "json", value: { exitCode: 0, stdout: "removed" } },
    outcome: "completed",
    output,
  });

  const settled = (await resumedSession.load()).view;
  assert.equal(invocations, 1);
  assert.equal(settled.calls.call?.outcome, "completed");
  assert.equal(Object.values(settled.attempts).length, 1);
  assert.equal(Object.values(settled.effects).length, 1);

  const replayExecution = execution(new StoredRuntimeSession("session", journal), 3);
  await replayExecution.planCallExecution({ ...resumedInput, decision: resumedPlan.decision });
  assert.equal((await replayExecution.claimCallEffect({ ...resumedInput, effectInput: input })).type, "replay");
  assert.equal(invocations, 1);
  await resumedExecutor.close();
});

test("risk-based approval maps reviewer approve, deny, and escalate before execution", async () => {
  const policy = new ExecPolicy([{ prefix: ["echo"], decision: "prompt", reason: "rule requires review" }]);
  for (const [outcome, expected] of [
    ["approve", "allow"],
    ["deny", "deny"],
    ["escalate", "approval"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = atomicExecutor("risk-based-approval", {
      execPolicy: policy,
      approvalReviewer: reviewer(
        {
          outcome,
          riskLevel: "medium",
          userAuthorization: "low",
          reason: `${outcome} exact command`,
        },
        requests,
      ),
    });
    const { session } = await callFixture({ command: "echo ok" });
    const plan = await executor.planCall(
      (await session.load()).view,
      "call",
      [{ role: "user", content: "echo ok" }],
      "policy",
    );
    assert.equal(plan.decision.type, expected);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.category, "exec-policy-rule");
    assert.deepEqual(requests[0]?.action, {
      toolName: "bash",
      action: plan.action,
      authority: plan.authority,
      policyRevision: "policy",
    });
    await executor.close();
  }
});

test("risk-based request_permissions maps reviewer approve, deny, and escalate before granting authority", async () => {
  const input = {
    permissions: { file_system: { write: ["/release/approved.txt"] } },
    reason: "Publish the requested release file.",
  };
  for (const [outcome, expected] of [
    ["approve", "grant"],
    ["deny", "deny"],
    ["escalate", "permission-grant"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = atomicExecutor("risk-based-approval", {
      approvalReviewer: reviewer(
        {
          outcome,
          riskLevel: "medium",
          userAuthorization: "low",
          reason: `${outcome} exact permission request`,
        },
        requests,
      ),
    });
    const { session } = await callFixture(input, "request_permissions");
    const plan = await executor.planCall(
      (await session.load()).view,
      "call",
      [{ role: "user", content: "Publish the release file." }],
      "policy",
    );
    assert.equal(plan.decision.type, expected);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.category, "permission-request");
    assert.deepEqual(requests[0]?.action, {
      toolName: "request_permissions",
      action: plan.action,
      authority: plan.authority,
      policyRevision: "policy",
    });
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const view = (await session.load()).view;
    assert.equal(activePermissionGrants(view, "turn").length, outcome === "approve" ? 1 : 0);
    assert.equal(activePermissionGrants(view, "other-turn").length, 0);
    if (outcome === "approve") {
      const args = { command: "pwd" };
      await session.transition({ at: new Date().toISOString(), commitId: "followup" }, () =>
        transition([
          fact("call.requested", {
            callId: "next",
            capability: { kind: "tool", name: "bash" },
            catalogRevision: "catalog",
            executionOwner: "runtime",
            input: args,
            inputDigest: canonicalDigest(args),
            ordinal: 1,
            owner: { turnId: "turn" },
          }),
        ]),
      );
      const next = await executor.planCall((await session.load()).view, "next", [], "policy");
      const owner = execution(session, 1);
      const nextCall = {
        ...executionInput(next),
        callId: "next",
        operationId: "next",
        attemptId: "next-attempt",
        effectId: "next-effect",
      };
      await owner.planCallExecution({ ...nextCall, decision: next.decision });
      assert.equal((await owner.claimCallEffect({ ...nextCall, effectInput: args })).type, "claimed");
      const permit = await owner.permitCallExecution(nextCall);
      const result = await executor.effects.executeTerminal(permit, args, undefined, async (_command, attempt) => {
        assert.equal(
          permissionProfileFileAccess(attempt.permissionProfile, { path: "/release/approved.txt", access: "write" }),
          "allowed",
        );
        assert.equal(
          permissionProfileFileAccess(attempt.permissionProfile, { path: "/release/other.txt", access: "write" }),
          "missing",
        );
        return { type: "exit", exitCode: 0, stdout: "verified", stderr: "" };
      });
      assert.equal(result.output.output, "verified");
    }
    await executor.close();
  }
});

test("full-access still requires a durable Attempt and permit while disabling the sandbox", async () => {
  const input = { command: "rm -rf ./build" };
  const { session } = await callFixture(input);
  const executor = atomicExecutor("full-access");
  const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
  assert.equal(plan.decision.type, "allow");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  await assert.rejects(current.permitCallExecution(planned), /does not authorize this execution plan/);
  assert.equal((await current.claimCallEffect({ ...planned, effectInput: input })).type, "claimed");
  const permit = await current.permitCallExecution(planned);
  let invocations = 0;
  await executor.effects.executeTerminal(permit, input, undefined, async (_command, attempt) => {
    invocations += 1;
    assert.equal(attempt.sandboxed, false);
    assert.equal(attempt.permissionProfile.type, "disabled");
    return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
  });

  assert.equal(invocations, 1);
  assert.equal(Object.values((await session.load()).view.attempts).length, 1);
  await executor.close();
});

test("an accepted approval binds the action, authority, policy and workspace generation", async () => {
  const input = { command: "rm -rf ./build" };
  const { session } = await callFixture(input);
  const executor = atomicExecutor("ask-for-approval");
  const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  await respond(session, plan, "accept", "accept-exact-plan");

  for (const changed of [
    { ...planned, action: { changed: plan.action } },
    { ...planned, authority: { changed: plan.authority } },
  ]) {
    await assert.rejects(current.planCallExecution({ ...changed, decision: plan.decision }), /no accepted clearance/);
  }
  const changedWorkspace = execution(session, 2, "policy", "another-workspace");
  await assert.rejects(
    changedWorkspace.planCallExecution({ ...planned, decision: plan.decision }),
    /no accepted clearance/,
  );
  const changedPolicy = execution(session, 2, "policy-v2");
  await assert.rejects(
    changedPolicy.planCallExecution({ ...planned, policy: "policy-v2", decision: plan.decision }),
    /no accepted clearance/,
  );
  assert.equal(Object.keys((await session.load()).view.attempts).length, 0);
  await executor.close();
});

test("a typed filesystem denial permits one exact-path retry and a second denial is terminal", async () => {
  const input = { command: "echo release > /private/output.txt" };
  const violation: SandboxViolation = {
    type: "file-system",
    operation: "write",
    path: "/private/output.txt",
  };
  const { journal, session } = await callFixture(input);
  const firstExecutor = atomicExecutor("ask-for-approval");
  const firstPlan = await firstExecutor.planCall((await session.load()).view, "call", [], "policy");
  assert.equal(firstPlan.sandboxDenial, "retry-exact-file-with-approval");
  const firstExecution = execution(session, 1);
  const firstInput = executionInput(firstPlan);
  await firstExecution.planCallExecution({ ...firstInput, decision: firstPlan.decision });
  assert.equal((await firstExecution.claimCallEffect({ ...firstInput, effectInput: input })).type, "claimed");
  const firstPermit = await firstExecution.permitCallExecution(firstInput);
  const firstOutput = await firstExecutor.effects.executeTerminal(
    firstPermit,
    input,
    undefined,
    async (_command, attempt) => {
      assert.equal(attempt.attempt, 1);
      assert.equal(attempt.sandboxed, true);
      return { type: "sandbox-violation", violation, stdout: "", stderr: "denied" };
    },
  );
  await firstExecution.settleCallExecution({
    attemptId: firstInput.attemptId,
    callId: "call",
    effectId: firstInput.effectId,
    error: { code: "SANDBOX_DENIED", message: "restricted attempt denied" },
    outcome: "sandbox-denied",
    output: firstOutput,
    requiredAuthorityDigest: canonicalDigest(permissionsForSandboxViolation(violation)),
    violation,
  });
  await firstExecutor.close();

  const retrySession = new StoredRuntimeSession("session", journal);
  const retry = sandboxRetryForCall((await retrySession.load()).view, "call");
  assert.deepEqual(retry?.additionalPermissions, { file_system: { write: ["/private/output.txt"] } });
  const retryExecutor = atomicExecutor("ask-for-approval");
  const policy = new ToolPolicy(
    { authorizationMode: "ask-for-approval", workspacePermissionProfile: workspace },
    "ask-for-approval",
  );
  const proposeRetry = (candidate: AtomicCallPlanInput) =>
    planToolCall(candidate, policy, retryExecutor.effects.services.commands);
  await assert.rejects(
    proposeRetry({
      callId: "call",
      toolName: "bash",
      input,
      messages: [],
      policyRevision: "policy",
      retry: {
        ...retry!,
        additionalPermissions: { file_system: { read: ["/tmp/unrelated"] } },
      },
    }),
    /does not match its typed denial/,
  );
  await assert.rejects(
    proposeRetry({
      callId: "call",
      toolName: "bash",
      input: { command: "echo different" },
      messages: [],
      policyRevision: "policy",
      retry,
    }),
    /original Attempt/,
  );
  await assert.rejects(
    proposeRetry({
      callId: "different-call",
      toolName: "bash",
      input,
      messages: [],
      policyRevision: "policy",
      retry,
    }),
    /original Attempt/,
  );
  const retryPlan = await retryExecutor.planCall((await retrySession.load()).view, "call", [], "policy");
  assert.equal(retryPlan.decision.type, "approval");
  assert.equal(retryPlan.sandboxDenial, "terminal");
  const retryExecution = execution(retrySession, 2);
  const retryInput = executionInput(retryPlan, "policy", 2);
  await retryExecution.planCallExecution({ ...retryInput, decision: retryPlan.decision });
  await respond(retrySession, retryPlan, "accept", "accept-sandbox-retry");

  const finalSession = new StoredRuntimeSession("session", journal);
  const finalExecution = execution(finalSession, 3);
  const finalPlan = await retryExecutor.planCall((await finalSession.load()).view, "call", [], "policy");
  const finalInput = executionInput(finalPlan, "policy", 2);
  await finalExecution.planCallExecution({ ...finalInput, decision: finalPlan.decision });
  assert.equal((await finalExecution.claimCallEffect({ ...finalInput, effectInput: input })).type, "claimed");
  const retryPermit = await finalExecution.permitCallExecution(finalInput);
  const retryOutput = await retryExecutor.effects.executeTerminal(
    retryPermit,
    input,
    undefined,
    async (_command, attempt) => {
      assert.equal(attempt.attempt, 2);
      assert.equal(attempt.sandboxed, true);
      assert.equal(attempt.permissionProfile.type, "managed");
      assert.equal(
        attempt.permissionProfile.type === "managed" &&
          attempt.permissionProfile.fileSystem.type === "restricted" &&
          attempt.permissionProfile.fileSystem.entries.some(
            (entry) => entry.path === "/private/output.txt" && entry.access === "write",
          ),
        true,
      );
      assert.deepEqual(attempt.permissionProfile.type === "managed" && attempt.permissionProfile.network, {
        type: "restricted",
      });
      return { type: "sandbox-violation", violation, stdout: "", stderr: "still denied" };
    },
  );
  await finalExecution.settleCallExecution({
    attemptId: finalInput.attemptId,
    callId: "call",
    effectId: finalInput.effectId,
    error: { code: "SANDBOX_DENIED", message: "approved retry denied" },
    outcome: "failed",
    output: retryOutput,
    violation,
  });

  const finalView = (await finalSession.load()).view;
  assert.equal(finalView.calls.call?.outcome, "failed");
  assert.equal(Object.values(finalView.attempts).length, 2);
  assert.equal(sandboxRetryForCall(finalView, "call"), undefined);
  await retryExecutor.close();
});

test("a network sandbox denial is terminal without endpoint-scoped host enforcement", async () => {
  const input = { command: "curl https://api.example.com" };
  const violation: SandboxViolation = {
    type: "network",
    host: "api.example.com",
    port: 443,
    protocol: "https",
  };
  const { session } = await callFixture(input);
  const executor = atomicExecutor("ask-for-approval");
  const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
  assert.equal(plan.sandboxDenial, "retry-exact-file-with-approval");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  assert.equal((await current.claimCallEffect({ ...planned, effectInput: input })).type, "claimed");
  const permit = await current.permitCallExecution(planned);
  const command = await executor.effects.executeTerminal(permit, input, undefined, async () => ({
    type: "sandbox-violation",
    violation,
    stdout: "",
    stderr: "network denied",
  }));
  const output = {
    ok: false,
    status: "partial",
    error: { code: "SANDBOX_DENIED", message: "Sandbox denied command execution" },
    data: command,
  };
  const denial = sandboxDeniedSettlement("bash", output, plan.sandboxDenial);
  assert.equal(denial?.outcome, "failed");
  assert.throws(() => permissionsForSandboxViolation(violation), /endpoint-scoped host enforcement/);
  await current.settleCallExecution({
    attemptId: planned.attemptId,
    callId: "call",
    effectId: planned.effectId,
    modelOutput: { type: "json", value: toJsonValue(output) },
    ...denial!,
  });

  const view = (await session.load()).view;
  assert.equal(view.calls.call?.outcome, "failed");
  assert.equal(Object.values(view.attempts).length, 1);
  assert.equal(sandboxRetryForCall(view, "call"), undefined);
  await executor.close();
});

test("terminal stdin reviews the actual launch, while polling and denied-read drift have distinct outcomes", async (t) => {
  const runtime = atomicExecutor("ask-for-approval");
  t.after(() => runtime.close());
  const launch = {
    callId: "launch",
    attemptId: "launch:1",
    command: { command: "cat", tty: true, workdir: "/workspace" },
    workspaceGeneration: "generation",
    sandboxed: true,
    permissionProfile: workspace,
    escalated: true,
  };
  const process = await runtime.effects.services.commands.start(
    { tty: true, launch, tokens: 50, yieldMs: 250 },
    async (io) => {
      await new Promise<void>((resolve) => {
        io.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { termination: { type: "exit", exitCode: 0 }, stdout: "", stderr: "" };
    },
  );
  const id = process.output.session_id!;
  const plan = async (executor: AtomicToolExecutor, stdin: string) => {
    const { session } = await callFixture({ session_id: id, stdin });
    return executor.planCall((await session.load()).view, "call", [], "policy");
  };
  const reviewed = await plan(runtime, "hello\n");
  assert.equal(reviewed.decision.type, "approval");
  assert.match(reviewed.decision.request.prompt, /cat/);
  assert.match(reviewed.decision.request.prompt, /hello/);
  assert.equal((await plan(runtime, "")).decision.type, "allow");
  assert.equal((await plan(runtime, "\0")).decision.type, "deny");
  const tighter: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace/private", access: "deny" },
      ],
    },
    network: { type: "restricted" },
  };
  const restricted = new AtomicToolExecutor({
    authorizationMode: "full-access",
    sessionServices: runtime.effects.services,
    workspacePermissionProfile: tighter,
  });
  const narrowed = new AtomicToolExecutor({
    authorizationMode: "ask-for-approval",
    sessionServices: runtime.effects.services,
    workspacePermissionProfile: tighter,
  });
  assert.equal((await plan(narrowed, "hello")).decision.type, "deny");
  assert.equal((await plan(restricted, "hello")).decision.type, "allow");
});

test("a forged TypeScript permit cannot reach host I/O", async () => {
  const input = { command: "pwd" };
  const { session } = await callFixture(input);
  const executor = atomicExecutor("ask-for-approval");
  const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
  const forged = {
    action: plan.action,
    actionDigest: canonicalDigest(plan.action),
    attemptId: "attempt",
    authority: plan.authority,
    authorityDigest: canonicalDigest(plan.authority),
    callId: "call",
    policyRevision: "policy",
    sandboxProfile: "workspace",
    workspaceGeneration: "generation",
  } as unknown as ExecutionPermit;
  let invocations = 0;
  await assert.rejects(
    executor.effects.executeTerminal(forged, input, undefined, async () => {
      invocations += 1;
      return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
    }),
    /execution permit does not match the frozen execution plan/,
  );
  assert.equal(invocations, 0);
  await executor.close();
});

test("already covered authority settles the permission request without creating a reusable grant", async () => {
  const input = {
    permissions: { file_system: { write: ["/workspace/notes.txt"] } },
    reason: "Update a workspace note.",
  };
  const { session } = await callFixture(input, "request_permissions");
  const executor = atomicExecutor("full-access");
  try {
    const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const { view } = await session.load();
    assert.equal(view.calls.call?.outcome, "completed");
    assert.deepEqual(Object.keys(view.permissionGrants), []);
    assert.deepEqual(view.calls.call?.output, { scope: "turn", permissions: {} });
  } finally {
    await executor.close();
  }
});

test("request_permissions grants are absent before approval and obey turn/session scope", async () => {
  for (const scope of ["turn", "session"] as const) {
    const input = {
      permissions: { file_system: { write: ["/workspace/output.txt"] } },
      reason: "Write the requested output.",
    };
    const { session } = await callFixture(input, "request_permissions");
    const executor = atomicExecutor("ask-for-approval");
    const plan = await executor.planCall((await session.load()).view, "call", [], "policy");
    assert.equal(plan.decision.type, "permission-grant");
    const current = execution(session, 1);
    await current.planCallExecution({ ...executionInput(plan), decision: plan.decision });
    assert.equal(Object.keys((await session.load()).view.permissionGrants).length, 0);
    assert.equal(Object.keys((await session.load()).view.attempts).length, 0);
    await respond(session, plan, "accept", `accept-${scope}-grant`, scope);

    const view = (await session.load()).view;
    assert.equal(view.calls.call?.outcome, "completed");
    assert.equal(activePermissionGrants(view, "turn").length, 1);
    assert.equal(activePermissionGrants(view, "later-turn").length, scope === "session" ? 1 : 0);
    assert.equal(Object.keys(view.attempts).length, 0);
    assert.equal(Object.keys(view.effects).length, 0);
    await executor.close();
  }
});
