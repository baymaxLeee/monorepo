import assert from "node:assert/strict";
import { test } from "node:test";

import { sessionExecPolicyRules, type ReadExecPolicyRules } from "../agent/exec-policy-rules.js";
import type { ExecutionEnvironment } from "../context/environment.js";
import { ExecPolicy } from "../exec-policy.js";
import { permissionProfileFileAccess } from "../execution/policy/file-access.js";
import {
  clonePermissionProfile,
  compilePermissionProfile,
  type PermissionProfile,
} from "../execution/policy/permissions.js";
import { StoredRuntimeSession } from "../execution/session/session.js";
import { toJsonValue } from "../harness/call-facts.js";
import { modelRunSettledFacts } from "../harness/facts.js";
import { activePermissionGrants } from "../harness/hitl/permissions.js";
import { projectSessionModelMessages } from "../harness/messages.js";
import { fact, transition } from "../harness/session-machine/commit.js";
import { HostTransitions } from "../harness/session-machine/host-transitions.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type CreateRuntimeSessionInput,
  type RuntimeSessionCommit,
  type RuntimeSessionRead,
  type RuntimeSessionSettings,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
} from "../hosts/fenced/storage.js";
import { defineExtension } from "../plugins/extension.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { JsonObject } from "../protocol/session-events/envelope.js";
import { emptySessionView, foldLine } from "../protocol/session-projection/index.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { OperationRegistry } from "./executed-tool-calls.js";
import type { ApprovalReviewDecision } from "./guardian/assessment.js";
import type { ApprovalReviewer } from "./guardian/reviewer.js";
import { createUIAgentToolManifests } from "./interaction/ui-agent.js";
import { createExecutionPlane, type ExecutionPlane } from "./orchestrator.js";
import { assertPermittedAction, type ExecutionPermit } from "./permit.js";
import { sandboxDeniedSettlement, type SandboxViolation } from "./runtimes/escalation.js";
import type { PlannedCall } from "./spec-plan.js";

const workspace = compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] }).profile;

class MemoryJournal implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();
  private readonly commits = new Map<string, string>();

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

function createTestExecutor(
  authorizationMode: "ask-for-approval" | "risk-based-approval" | "full-access",
  options: {
    approvalReviewer?: ApprovalReviewer;
    execPolicy?: ExecPolicy;
    readExecPolicyRules?: ReadExecPolicyRules;
  } = {},
) {
  return createExecutionPlane({
    authorizationMode,
    workspacePermissionProfile: workspace,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
    execPolicy: options.execPolicy ?? new ExecPolicy(),
    approvalReviewer: options.approvalReviewer,
    readExecPolicyRules: options.readExecPolicyRules,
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

async function callFixture(
  input: unknown,
  name = "bash",
  metadata?: JsonObject,
  executionOwner: "client" | "runtime" = "runtime",
) {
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
        capability: { kind: "tool", name, ...(metadata ? { metadata } : {}) },
        catalogRevision: "catalog",
        executionOwner,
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
  return new HostTransitions(
    session.forTurnAttempt("turn", epoch),
    "turn",
    epoch,
    "catalog",
    policy,
    "workspace",
    generation,
    "ask-for-approval",
    testEnvironment,
  );
}

const testEnvironment: ExecutionEnvironment = {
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
  permissions: { profileId: "workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
};

function executionInput(plan: PlannedCall, policy = "policy", attempt = 1) {
  return {
    action: plan.action,
    attemptId: `attempt-${attempt}`,
    authority: plan.authority,
    callId: "call",
    effectClass: "write" as const,
    effectId: `effect-${attempt}`,
    operationId: attempt === 1 ? "call" : `call:retry:attempt-${attempt - 1}`,
    policy,
  };
}

async function respond(
  session: StoredRuntimeSession,
  plan: PlannedCall,
  optionId: string,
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
  const executor = createTestExecutor("ask-for-approval");
  const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
  assert.equal(plan.decision.type, "approval");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });

  const invocations = 0;
  assert.equal(Object.keys((await session.load()).view.attempts).length, 0);
  await assert.rejects(current.permitCallExecution(planned), /not the running owner/);
  await respond(session, plan, "decline", "decline-call");

  const view = (await session.load()).view;
  assert.equal(view.calls.call?.outcome, "rejected");
  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(invocations, 0);
  await executor.close();
});

test("a command prefix cannot widen a mandatory sandbox, even when the call requests escalation", async () => {
  const profile = compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace"] }).profile;
  assert.equal(profile.type, "managed");
  assert.equal(profile.fileSystem.type, "restricted");
  profile.fileSystem.entries.push({ path: "/private", access: "deny" });
  for (const sandbox_permissions of ["use_default", "require_escalated"]) {
    const { session } = await callFixture({ command: "inspect file", sandbox_permissions });
    const executor = createExecutionPlane({
      authorizationMode: "ask-for-approval",
      workspacePermissionProfile: profile,
      execPolicy: new ExecPolicy([{ prefix: ["inspect"], decision: "allow", bypassSandbox: true }]),
    });
    try {
      const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
      assert.equal(plan.decision.type, "allow");
      assert.deepEqual(plan.authority, { toolName: "bash", permissionProfile: clonePermissionProfile(profile) });
    } finally {
      await executor.close();
    }
  }
});

test("an explicit prompt-user rule only offers a one-time human decision", async () => {
  const { session } = await callFixture({ command: "inspect file" });
  const executor = createTestExecutor("risk-based-approval", {
    execPolicy: new ExecPolicy([{ prefix: ["inspect"], decision: "prompt-user" }]),
  });
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    assert.deepEqual(
      plan.decision.request.options?.map((option) => option.id),
      ["accept", "decline"],
    );
  } finally {
    await executor.close();
  }
});

test("explicit escalation with denied reads asks the user and retains enforced restrictions", async () => {
  const profile: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/workspace", access: "write" },
        { path: "/run/control", access: "deny" },
      ],
    },
    network: { type: "managed", endpoints: [] },
  };
  const { session } = await callFixture({ command: "echo approved", sandbox_permissions: "require_escalated" });
  const executor = createExecutionPlane({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: profile,
    fileSystemPolicy: {
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace",
      immutableWriteRoots: ["/workspace/sources"],
    },
  });
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    assert.deepEqual(plan.authority, {
      toolName: "bash",
      permissionProfile: {
        type: "managed",
        fileSystem: {
          type: "restricted",
          entries: [
            { path: "/", access: "write" },
            { path: "/workspace/sources", access: "read" },
            { path: "/run/control", access: "deny" },
          ],
        },
        network: profile.network,
      },
    });
    const current = execution(session, 1);
    const planned = executionInput(plan);
    await current.planCallExecution({ ...planned, decision: plan.decision });
    await assert.rejects(current.permitCallExecution(planned));
    await respond(session, plan, "accept", "accept-escalation");
    const resumed = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.deepEqual(resumed.authority, plan.authority);
    await current.planCallExecution({ ...planned, decision: resumed.decision });
    assert.equal((await session.load()).view.attempts[planned.attemptId]?.status, "running");
  } finally {
    await executor.close();
  }
});

for (const input of [
  { command: "rm -rf ./build" },
  {
    command: "docker version",
    sandbox_permissions: "require_escalated",
    justification: "Read the local daemon version?",
  },
] as const) {
  test(`an accepted approval resumes ${input.command} on a fresh executor exactly once`, async () => {
    const { journal, session } = await callFixture(input);
    const firstExecutor = createTestExecutor("ask-for-approval");
    const firstPlan = await firstExecutor.freezePlan((await session.load()).view, "call", "policy");
    await execution(session, 1).planCallExecution({
      ...executionInput(firstPlan),
      decision: firstPlan.decision,
    });
    await respond(session, firstPlan, "accept", "accept-call");
    await firstExecutor.close();

    const resumedSession = new StoredRuntimeSession("session", journal);
    const resumedExecution = execution(resumedSession, 2);
    const changed = createTestExecutor("full-access");
    const stale = await changed.freezePlan((await resumedSession.load()).view, "call", "changed-policy");
    assert.equal(stale.decision.type, "deny");
    await changed.close();
    const resumedExecutor = createTestExecutor("ask-for-approval");
    const resumedPlan = await resumedExecutor.freezePlan((await resumedSession.load()).view, "call", "policy");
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
    const output = await resumedExecutor.tools.executeTerminal(permit, input, undefined, async (_command, attempt) => {
      invocations += 1;
      assert.equal(attempt.permissionProfile.type !== "disabled", !("sandbox_permissions" in input));
      if ("sandbox_permissions" in input) assert.deepEqual(attempt.permissionProfile, { type: "disabled" });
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
}

test("page actions use the session reviewer for the complete batch including deletion, reads stay free", async () => {
  const input = {
    steps: [
      { ref: "board", action: "createNode", args: ["text", 0, 0] },
      { ref: "board", action: "deleteNode", args: ["node", 2] },
    ],
  };
  for (const [mode, outcome, expected] of [
    ["ask-for-approval", "approve", "approval"],
    ["risk-based-approval", "approve", "allow"],
    ["risk-based-approval", "deny", "deny"],
    ["risk-based-approval", "error", "deny"],
    ["full-access", "deny", "allow"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = createTestExecutor(mode, {
      approvalReviewer:
        outcome === "error"
          ? {
              async review(request) {
                requests.push(request);
                throw new Error("unavailable");
              },
            }
          : reviewer({ outcome, riskLevel: "medium", userAuthorization: "high", reason: "reviewed" }, requests),
    });
    try {
      for (const manifest of createUIAgentToolManifests()) {
        const { session } = await callFixture(
          manifest.name === "act" ? input : {},
          manifest.name,
          manifest.tool?.metadata as JsonObject,
          "client",
        );
        const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
        assert.equal(plan.decision.type, manifest.name === "act" ? expected : "allow");
        if (plan.decision.type === "approval")
          assert.deepEqual(
            plan.decision.request.options?.map((option) => option.id),
            ["accept", "decline"],
          );
      }
      assert.equal(requests.length, mode === "risk-based-approval" ? 1 : 0);
      if (requests.length) assert.deepEqual(requests[0].action.action, input);
    } finally {
      await executor.close();
    }
  }
});

test("only accepted page actions dispatch one client result after the frozen approval resumes", async () => {
  const input = { steps: [{ ref: "board", action: "deleteNode", args: ["node", 2] }] };
  const metadata = createUIAgentToolManifests().find((tool) => tool.name === "act")!.tool!.metadata as JsonObject;
  for (const option of ["accept", "decline"]) {
    const { session } = await callFixture(input, "act", metadata, "client");
    const executor = createTestExecutor("ask-for-approval");
    try {
      async function run(epoch: number) {
        const { view, currentSettingsRevision } = await session.load();
        const action = driveKernel(view);
        assert.equal(action.type, "execute-calls");
        await executor.execute(
          action.callIds,
          action.turnId,
          { action, view, currentSettingsRevision },
          {
            supportsParallel: () => false,
            async resolveCall(callId) {
              return {
                callId,
                toolName: "act",
                policyRevision: "policy",
                authorizationMode: "ask-for-approval",
                effectClass: "write",
                async invoke() {
                  return assert.fail("the host must never invoke a browser action");
                },
              };
            },
            async inspectEffect() {
              return assert.fail("a page effect requires the client receipt");
            },
          },
          { bindExecution: async () => execution(session, epoch), loadView: async () => (await session.load()).view },
        );
      }
      await run(1);
      const waiting = (await session.load()).view;
      assert.equal(driveKernel(waiting).type, "wait-interaction");
      const plan = await executor.freezePlan(waiting, "call", "policy");
      assert.equal(plan.decision.type, "approval");
      assert.deepEqual(waiting.attempts, {});
      await respond(session, plan, option, "review");
      if (option === "accept") await run(2);
      const { view } = await session.load();
      assert.equal(Object.keys(view.attempts).length, option === "accept" ? 1 : 0);
      assert.equal(Object.keys(view.effects).length, option === "accept" ? 1 : 0);
      const pending = Object.values(view.interactions).filter((row) => row.status === "open");
      assert.deepEqual(
        pending.map((row) => row.request.kind),
        option === "accept" ? ["client-result"] : [],
      );
      if (option === "accept") {
        assert.equal(driveKernel(view).type, "wait-interaction");
        const attempt = Object.values(view.attempts)[0]!;
        const effect = Object.values(view.effects)[0]!;
        assert.equal(attempt.clearanceInteractionId, plan.decision.interactionId);
        assert.equal(effect.status, "dispatched");
        assert.equal(effect.inputDigest, canonicalDigest({ toolName: "act", input }));
        const result = pending[0]!;
        const command = {
          interactionId: result.interactionId,
          subjectRevision: result.subjectRevision,
          idempotencyKey: "result",
          value: {
            data: {
              ok: true,
              status: "completed",
              data: { ok: true, steps: [{ step: 0, ref: "board" }], appeared: [], values: {} },
            },
          },
        };
        const sender = { principal: { type: "user" as const, id: "user" }, source: { channel: "test" } };
        await session.respondToInteraction(command, sender);
        await session.respondToInteraction(command, sender);
        const settled = (await session.load()).view;
        assert.equal(settled.calls.call?.outcome, "completed");
        assert.equal(settled.effects[effect.effectId]?.status, "settled");
        assert.equal(
          Object.values(settled.interactions).some((row) => row.status === "open"),
          false,
        );
      }
    } finally {
      await executor.close();
    }
  }
});

test("risk-based approval maps reviewer approve and deny before execution", async () => {
  const policy = new ExecPolicy([{ prefix: ["echo"], decision: "prompt", reason: "rule requires review" }]);
  for (const [outcome, expected] of [
    ["approve", "allow"],
    ["deny", "deny"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = createTestExecutor("risk-based-approval", {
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
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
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

test("denied destructive actions return the risk and require informed approval without executing or silently retrying", async () => {
  const { session } = await callFixture({ command: "rm -rf ./data" });
  const executor = createTestExecutor("risk-based-approval", {
    approvalReviewer: reviewer({
      outcome: "deny",
      riskLevel: "high",
      userAuthorization: "low",
      reason: "data contains uncommitted user edits",
    }),
  });
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "deny");
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const { view } = await session.load();
    assert.equal(view.calls.call?.outcome, "rejected");
    assert.deepEqual(view.attempts, {});
    assert.deepEqual(view.effects, {});
    assert.deepEqual(view.interactions, {});
    const output = JSON.stringify(await projectSessionModelMessages(view));
    assert.match(output, /uncommitted user edits/);
    assert.match(output, /Do not bypass/);
    assert.match(output, /explicit approval/);
  } finally {
    await executor.close();
  }
});

test("an in-scope refactor patch can replace a workspace file without individual approvals", async () => {
  const { session } = await callFixture(
    "*** Begin Patch\n*** Delete File: old.ts\n*** Add File: new.ts\n+export const value = 1;\n*** End Patch",
    "apply_patch",
  );
  const executor = createTestExecutor("risk-based-approval", {
    approvalReviewer: {
      async review() {
        return assert.fail("unexpected review");
      },
    },
  });
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "allow");
    assert.deepEqual((plan.authority as { accesses: unknown }).accesses, [
      { path: "/workspace/old.ts", access: "write" },
      { path: "/workspace/new.ts", access: "write" },
    ]);
  } finally {
    await executor.close();
  }
});

test("MCP approval binds the registration and offers session reuse only for stable identities", async () => {
  const executor = createTestExecutor("ask-for-approval");
  try {
    const planFor = async (digest: string, sessionReuse: boolean) => {
      const { session } = await callFixture({}, "mcp__test__op", {
        agent: {
          source: "mcp",
          capability: "external",
          execution: "inline",
          effect: "write",
          trust: "open-world",
          pluginApprovalKey: { digest, session: sessionReuse },
        },
      });
      const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
      assert.equal(plan.decision.type, "approval");
      assert.equal(
        plan.decision.request.options?.some(({ id }) => id === "approve-for-session"),
        sessionReuse,
      );
      return plan.authority;
    };
    assert.notDeepEqual(await planFor("one", true), await planFor("two", true));
    await planFor("external", false);
  } finally {
    await executor.close();
  }
});

test("MCP auto policy reviews unknown, destructive and open-world writes but admits classified closed operations", async () => {
  const executor = createTestExecutor("ask-for-approval");
  try {
    for (const [effect, trust, expected] of [
      ["read", "open-world", "allow"],
      ["update", "closed", "allow"],
      ["write", "open-world", "approval"],
      ["destructive", "closed", "approval"],
      ["unknown", "closed", "approval"],
      ["write", "unknown", "approval"],
    ] as const) {
      const { session } = await callFixture({}, "mcp__test__op", {
        agent: {
          source: "mcp",
          capability: "external",
          execution: "inline",
          effect,
          trust,
          pluginApprovalKey: { digest: "demo", session: true },
        },
      });
      const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
      assert.equal(plan.decision.type, expected, effect + "/" + trust);
    }
  } finally {
    await executor.close();
  }
});

test("explicit escalation reviews native authority only when approvals are enabled", async () => {
  const input = { command: "docker version", sandbox_permissions: "require_escalated" };
  for (const [mode, decision] of [
    ["ask-for-approval", "approval"],
    ["risk-based-approval", "deny"],
    ["full-access", "deny"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = createTestExecutor(mode, {
      approvalReviewer: reviewer(
        {
          outcome: "deny",
          riskLevel: "high",
          userAuthorization: "low",
          reason: "declined",
        },
        requests,
      ),
    });
    const { session } = await callFixture(input);
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, decision);
    if (mode === "full-access") {
      assert.equal(plan.authority, null);
      assert.ok(plan.decision.type === "deny");
      assert.match(plan.decision.reason, /never.*escalated/i);
    } else {
      assert.deepEqual(plan.authority, { toolName: "bash", permissionProfile: { type: "disabled" } });
    }
    assert.equal(requests.length, mode === "risk-based-approval" ? 1 : 0);
    if (requests.length) assert.deepEqual(requests[0]?.action.authority, plan.authority);
    await executor.close();
  }
});

test("risk-based request_permissions maps reviewer approve and deny before granting authority", async () => {
  const input = {
    permissions: { file_system: { write: ["/release/approved.txt"] } },
    reason: "Publish the requested release file.",
  };
  for (const [outcome, expected] of [
    ["approve", "grant"],
    ["deny", "deny"],
  ] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const executor = createTestExecutor("risk-based-approval", {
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
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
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
    assert.equal(activePermissionGrants(view, "turn", "policy").length, outcome === "approve" ? 1 : 0);
    assert.equal(activePermissionGrants(view, "other-turn", "policy").length, 0);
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
      const next = await executor.freezePlan((await session.load()).view, "next", "policy");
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
      const result = await executor.tools.executeTerminal(permit, args, undefined, async (_command, attempt) => {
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

test("full-access keeps a dangerous command terminally denied", async () => {
  const input = { command: "rm -rf ./build" };
  const { session } = await callFixture(input);
  const executor = createTestExecutor("full-access");
  const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
  assert.equal(plan.decision.type, "deny");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  const view = (await session.load()).view;
  assert.equal(view.calls.call?.outcome, "rejected");
  assert.equal(Object.values(view.attempts).length, 0);
  assert.equal(Object.values(view.effects).length, 0);
  await executor.close();
});

test("an accepted approval resumes only its durable frozen execution plan", async () => {
  const input = { command: "rm -rf ./build" };
  const { session } = await callFixture(input);
  const executor = createTestExecutor("ask-for-approval");
  const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  await respond(session, plan, "accept", "accept-exact-plan");

  await assert.rejects(
    current.planCallExecution({
      ...planned,
      action: { changed: plan.action },
      authority: { changed: plan.authority },
      policy: "changed-policy",
      operationId: "changed-operation",
      decision: plan.decision,
    }),
    /active security contract/,
  );
  await current.planCallExecution({ ...planned, decision: plan.decision });
  const attempt = Object.values((await session.load()).view.attempts)[0];
  assert.deepEqual(attempt.plan.action, plan.action);
  assert.deepEqual(attempt.plan.authority, plan.authority);
  assert.equal(attempt.plan.policyRevision, "policy");
  assert.equal(attempt.plan.operationId, "call");
  await executor.close();
});

test("a sandbox denial is terminal because added authority cannot prove replay is safe", async () => {
  const input = { command: "curl https://api.example.com" };
  const violation: SandboxViolation = {
    type: "network",
    environmentId: "test",
    host: "api.example.com",
    port: 443,
    protocol: "https",
  };
  const { session } = await callFixture(input);
  const executor = createTestExecutor("ask-for-approval");
  const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
  const current = execution(session, 1);
  const planned = executionInput(plan);
  await current.planCallExecution({ ...planned, decision: plan.decision });
  assert.equal((await current.claimCallEffect({ ...planned, effectInput: input })).type, "claimed");
  const permit = await current.permitCallExecution(planned);
  const command = await executor.tools.executeTerminal(permit, input, undefined, async () => ({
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
  const denial = sandboxDeniedSettlement("bash", output);
  assert.equal(denial?.outcome, "failed");
  await current.settleCallExecution({
    attemptId: planned.attemptId,
    callId: "call",
    effectId: planned.effectId,
    modelOutput: { type: "json", value: toJsonValue(output) },
    ...denial,
  });

  const view = (await session.load()).view;
  assert.equal(view.calls.call?.status, "settled");
  assert.equal(view.calls.call?.outcome, "failed");
  assert.equal(Object.values(view.attempts).length, 1);
  await executor.close();
});

test("terminal stdin reviews the actual launch, while polling and denied-read drift have distinct outcomes", async (t) => {
  const runtime = createTestExecutor("ask-for-approval");
  t.after(() => runtime.close());
  const launch = {
    callId: "launch",
    attemptId: "launch:1",
    command: { command: "cat", tty: true, workdir: "/workspace" },
    workspaceGeneration: "generation",
    permissionProfile: workspace,
    escalated: true,
  };
  const process = await runtime.tools.services.commands.start(
    { tty: true, launch, tokens: 50, yieldMs: 250 },
    async (io) => {
      io.started();
      await new Promise<void>((resolve) => {
        io.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { termination: { type: "exit", exitCode: 0 }, stdout: "", stderr: "" };
    },
  );
  const id = process.output.session_id!;
  const plan = async (executor: ExecutionPlane, stdin: string) => {
    const { session } = await callFixture({ session_id: id, stdin });
    return executor.freezePlan((await session.load()).view, "call", "policy");
  };
  const reviewed = await plan(runtime, "hello\n");
  assert.equal(reviewed.decision.type, "approval");
  assert.deepEqual(
    reviewed.decision.request.options?.map(({ id }) => id),
    ["accept", "decline"],
  );
  assert.equal((await plan(runtime, "数".repeat(2700))).decision.type, "deny");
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
    network: { type: "managed", endpoints: [] },
  };
  const restricted = createExecutionPlane({
    authorizationMode: "full-access",
    turnServices: runtime.tools.services,
    workspacePermissionProfile: tighter,
  });
  const narrowed = createExecutionPlane({
    authorizationMode: "ask-for-approval",
    turnServices: runtime.tools.services,
    workspacePermissionProfile: tighter,
  });
  assert.equal((await plan(narrowed, "hello")).decision.type, "deny");
  assert.equal((await plan(restricted, "hello")).decision.type, "allow");
});

test("a forged TypeScript permit cannot reach host I/O", async () => {
  const input = { command: "pwd" };
  const { session } = await callFixture(input);
  const executor = createTestExecutor("ask-for-approval");
  const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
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
    executor.tools.executeTerminal(forged, input, undefined, async () => {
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
  const executor = createTestExecutor("full-access");
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const { view } = await session.load();
    assert.equal(view.calls.call?.outcome, "completed");
    assert.deepEqual(Object.keys(view.permissionGrants), []);
    assert.deepEqual(view.calls.call?.output, { scope: "turn", permissions: {} });
  } finally {
    await executor.close();
  }
});

test("a declined request_permissions reports the denial to the model without granting access", async () => {
  const { session } = await callFixture(
    { permissions: { file_system: { write: ["/workspace/output.txt"] } }, reason: "Write the requested output." },
    "request_permissions",
  );
  const executor = createTestExecutor("ask-for-approval");
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    await respond(session, plan, "decline", "decline-permission-grant");

    const { view } = await session.load();
    assert.equal(view.calls.call?.outcome, "rejected");
    assert.deepEqual(view.permissionGrants, {});
    const messages = await projectSessionModelMessages(view);
    assert.deepEqual(
      messages.filter((message) => message.role === "tool").flatMap((message) => message.content),
      [
        {
          type: "tool-result",
          toolCallId: "call",
          toolName: "request_permissions",
          output: {
            type: "execution-denied",
            reason: "The user declined the permission request. No permissions were granted.",
          },
        },
      ],
    );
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
    const executor = createTestExecutor("ask-for-approval");
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "permission-grant");
    const current = execution(session, 1);
    await current.planCallExecution({ ...executionInput(plan), decision: plan.decision });
    assert.equal(Object.keys((await session.load()).view.permissionGrants).length, 0);
    assert.equal(Object.keys((await session.load()).view.attempts).length, 0);
    await respond(session, plan, "accept", `accept-${scope}-grant`, scope);

    const view = (await session.load()).view;
    assert.equal(view.calls.call?.outcome, "completed");
    assert.equal(activePermissionGrants(view, "turn", "policy").length, 1);
    assert.equal(activePermissionGrants(view, "later-turn", "policy").length, scope === "session" ? 1 : 0);
    assert.equal(activePermissionGrants(view, "turn", "changed").length, 0);
    assert.equal(Object.keys(view.attempts).length, 0);
    assert.equal(Object.keys(view.effects).length, 0);
    await executor.close();
  }
});

test("journal-native delegation settles without a physical Attempt or Effect", async () => {
  const { session } = await callFixture({ task_name: "child", message: "work" }, "spawn_agent");
  const executionPlane = createTestExecutor("full-access");
  let journalInvocations = 0;
  const { view, currentSettingsRevision } = await session.load();
  await executionPlane.execute(
    ["call"],
    "turn",
    { action: { type: "execute-calls", turnId: "turn", callIds: ["call"] }, view, currentSettingsRevision },
    {
      supportsParallel: () => false,
      async resolveCall() {
        return {
          callId: "call",
          toolName: "spawn_agent",
          policyRevision: "policy",
          authorizationMode: "full-access",
          effectClass: "write",

          async invokeJournal() {
            journalInvocations++;
            const output = { taskId: "task-1", childSessionId: "child-1", name: "child" };
            return { output, modelOutput: { type: "json", value: output } };
          },
        };
      },
      async inspectEffect() {
        throw new Error("journal-native control has no physical Effect");
      },
    },
    {
      bindExecution: async () => execution(session, 1),
      loadView: async () => (await session.load()).view,
    },
  );
  const settled = (await session.load()).view;
  assert.equal(journalInvocations, 1);
  assert.equal(settled.calls.call?.outcome, "completed");
  assert.equal(Object.keys(settled.attempts).length, 0);
  assert.equal(Object.keys(settled.effects).length, 0);
  await executionPlane.close();
});

test("journal-native policy rejection freezes a model-visible denial", async () => {
  const { session } = await callFixture({ task_name: "child", message: "work" }, "spawn_agent");
  const executionPlane = createTestExecutor("ask-for-approval");
  const { view, currentSettingsRevision } = await session.load();
  await executionPlane.execute(
    ["call"],
    "turn",
    { action: { type: "execute-calls", turnId: "turn", callIds: ["call"] }, view, currentSettingsRevision },
    {
      supportsParallel: () => false,
      async resolveCall() {
        return {
          callId: "call",
          toolName: "spawn_agent",
          policyRevision: "policy",
          authorizationMode: "ask-for-approval",
          effectClass: "write",

          async invokeJournal() {
            throw new Error("a rejected journal-native Call must not run");
          },
        };
      },
      async inspectEffect() {
        throw new Error("journal-native control has no physical Effect");
      },
    },
    {
      bindExecution: async () => execution(session, 1),
      loadView: async () => (await session.load()).view,
    },
  );
  const settled = (await session.load()).view;
  assert.deepEqual(settled.calls.call?.modelOutput, {
    type: "execution-denied",
    reason: "Journal-native controls cannot suspend behind execution approval",
  });
  await assert.doesNotReject(projectSessionModelMessages(settled));
  await executionPlane.close();
});

test("recovery preserves a completed operation's business failure and frozen model output", async () => {
  const input = { command: "echo run" };
  const { session } = await callFixture(input);
  const executionPlane = createTestExecutor("ask-for-approval");
  const view = (await session.load()).view;
  const planned = await executionPlane.freezePlan(view, "call", "policy");
  const active = execution(session, 1);
  const executionRequest = executionInput(planned);
  await active.planCallExecution({ ...executionRequest, decision: planned.decision });
  assert.equal((await active.claimCallEffect({ ...executionRequest, effectInput: input })).type, "claimed");
  await active.dispatchCallEffect(executionRequest, {
    hostExecutionId: "host:call",
    hostIncarnation: "host",
    hostCapabilityDigest: (await active.permitCallExecution(executionRequest)).hostCapabilityDigest,
  });
  const effect = Object.values((await session.load()).view.effects)[0];
  const modelOutput = { type: "error-text" as const, value: "business rejected" };
  await executionPlane.reconcile(
    effect,
    {
      action: { type: "reconcile-effect", turnId: "turn", callId: "call", effectId: effect.effectId },
      ...(await session.load()),
    },
    {
      supportsParallel: () => false,
      async resolveCall() {
        throw new Error("recovery must use durable operation evidence");
      },
      async inspectEffect() {
        return {
          state: "completed" as const,
          output: { ok: false, error: { code: "BUSINESS_REJECTED", message: "business rejected" } },
          modelOutput,
        };
      },
    },
    active,
  );
  const settled = (await session.load()).view.calls.call;
  assert.equal(settled?.outcome, "failed");
  assert.deepEqual(settled?.modelOutput, modelOutput);
  await executionPlane.close();
});

test("a write with an unconfirmed receipt is unknown to the journal and to the next model", async () => {
  const { session } = await callFixture({ command: "echo run" });
  const executionPlane = createTestExecutor("ask-for-approval");
  const operations = new OperationRegistry("session", {
    async dispatchHostOperation(_session, operation) {
      return { operation, admitted: true };
    },
    async settleHostOperation() {
      throw new Error("lost database response");
    },
    async loadHostOperation() {
      throw new Error("receipt unavailable");
    },
  });
  let writes = 0;
  try {
    await executionPlane.execute(
      ["call"],
      "turn",
      { action: { type: "execute-calls", turnId: "turn", callIds: ["call"] }, ...(await session.load()) },
      {
        supportsParallel: () => false,
        async resolveCall() {
          return {
            callId: "call",
            toolName: "bash",
            policyRevision: "policy",
            authorizationMode: "ask-for-approval",
            effectClass: "write",
            invoke: async (_input, permit, signal, dispatched) =>
              operations.run(
                {
                  operationId: permit.operationId,
                  inputDigest: permit.inputDigest,
                  hostCapabilityDigest: permit.hostCapabilityDigest,
                  signal,
                },
                dispatched,
                async () => {
                  writes++;
                  return { output: "written", modelOutput: { type: "text" as const, value: "written" } };
                },
              ),
          };
        },
        inspectEffect: (effect) => operations.inspect(effect, effect.hostCapabilityDigest!),
      },
      { bindExecution: async () => execution(session, 1), loadView: async () => (await session.load()).view },
    );
    const { view } = await session.load();
    assert.equal(writes, 1);
    assert.deepEqual(
      Object.values(view.effects).map((effect) => effect.outcome),
      ["unknown"],
    );
    assert.deepEqual(
      Object.values(view.attempts).map((attempt) => attempt.outcome),
      ["unknown"],
    );
    assert.equal(view.calls.call?.outcome, "abandoned");
    assert.equal(view.calls.call?.error?.code, "HOST_RESULT_UNCONFIRMED");
    assert.match(
      JSON.stringify(await projectSessionModelMessages(view)),
      /may already have taken effect.*check whether it already happened/,
    );
  } finally {
    await executionPlane.close();
  }
});

test("recovery tells the model that an unknown operation may already have taken effect", async () => {
  const input = { command: "touch release.txt" };
  const { session } = await callFixture(input);
  const executionPlane = createTestExecutor("full-access");
  const view = (await session.load()).view;
  const planned = await executionPlane.freezePlan(view, "call", "policy");
  const active = execution(session, 1);
  const executionRequest = executionInput(planned);
  await active.planCallExecution({ ...executionRequest, decision: planned.decision });
  assert.equal((await active.claimCallEffect({ ...executionRequest, effectInput: input })).type, "claimed");
  const effect = Object.values((await session.load()).view.effects)[0];
  await executionPlane.reconcile(
    effect,
    {
      action: { type: "reconcile-effect", turnId: "turn", callId: "call", effectId: effect.effectId },
      ...(await session.load()),
    },
    {
      supportsParallel: () => false,
      async resolveCall() {
        throw new Error("recovery must use durable operation evidence");
      },
      async inspectEffect() {
        return {
          state: "unknown" as const,
          reason: { code: "HOST_OPERATION_INTERRUPTED", message: "The previous Host stopped." },
        };
      },
    },
    active,
  );
  const settled = (await session.load()).view.calls.call;
  assert.equal(settled?.outcome, "abandoned");
  assert.equal(settled?.modelOutput?.type, "error-text");
  assert.match(
    settled?.modelOutput?.type === "error-text" ? settled.modelOutput.value : "",
    /may already have taken effect.*check whether it already happened/i,
  );
  await executionPlane.close();
});

test("tree rules are read once for a new command and never for a poll, other tool or frozen plan", async () => {
  let reads = 0;
  const executor = createTestExecutor("ask-for-approval", {
    readExecPolicyRules: async () => {
      reads++;
      return [];
    },
  });
  try {
    const file = await callFixture({ path: "report.txt" }, "read_file");
    const poll = await callFixture({ session_id: 123 });
    await executor.freezePlan((await file.session.load()).view, "call", "policy");
    await executor.freezePlan((await poll.session.load()).view, "call", "policy");
    assert.equal(reads, 0);
    const { session } = await callFixture({ command: "touch ./report", sandbox_permissions: "require_escalated" });
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    assert.equal(reads, 1);
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const pending = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.deepEqual(pending.authority, plan.authority);
    await respond(session, plan, "accept", "accept-once");
    const approved = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.deepEqual(approved.authority, plan.authority);
    assert.equal(reads, 1);
  } finally {
    await executor.close();
  }
});

test("one explicit command rule covers later tree calls without settling other open Interactions", async () => {
  const input = {
    command: "touch ./build",
    sandbox_permissions: "require_escalated",
    prefix_rule: ["touch", "./build"],
  };
  const { session: source } = await callFixture(input);
  const { session: sibling } = await callFixture(input);
  const sourceExecutor = createTestExecutor("ask-for-approval");
  const siblingExecutor = createTestExecutor("ask-for-approval", {
    readExecPolicyRules: async () => sessionExecPolicyRules((await source.load()).view),
  });
  try {
    const plan = await sourceExecutor.freezePlan((await source.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    if (plan.decision.type !== "approval") return;
    await execution(source, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    const siblingPlan = await siblingExecutor.freezePlan((await sibling.load()).view, "call", "policy");
    await execution(sibling, 1).planCallExecution({ ...executionInput(siblingPlan), decision: siblingPlan.decision });
    await source.respondToInteraction(
      {
        interactionId: plan.decision.interactionId,
        subjectRevision: 1,
        idempotencyKey: "rule-approval",
        value: { optionId: "approve-execpolicy-amendment" },
      },
      { principal: { type: "user", id: "user" } },
    );
    assert.equal(Object.values((await sibling.load()).view.interactions)[0]?.status, "open");
    assert.equal(Object.keys((await sibling.load()).view.attempts).length, 0);
    assert.equal(
      (await siblingExecutor.freezePlan((await sibling.load()).view, "call", "policy")).decision.type,
      "approval",
    );
    const { session: later } = await callFixture(input);
    assert.equal(
      (await siblingExecutor.freezePlan((await later.load()).view, "call", "policy")).decision.type,
      "allow",
    );
    assert.equal(
      (await siblingExecutor.freezePlan((await later.load()).view, "call", "changed-policy")).decision.type,
      "approval",
    );
    const { session: other } = await callFixture({
      command: "touch ./other",
      sandbox_permissions: "require_escalated",
    });
    assert.equal(
      (await siblingExecutor.freezePlan((await other.load()).view, "call", "policy")).decision.type,
      "approval",
    );
    assert.equal(Object.keys((await source.load()).view.approvalGrants).length, 0);
    const changedReason = await callFixture({ ...input, justification: "Another reason for the same command" });
    assert.equal(
      (await siblingExecutor.freezePlan((await changedReason.session.load()).view, "call", "policy")).decision.type,
      "allow",
    );
  } finally {
    await sourceExecutor.close();
    await siblingExecutor.close();
  }
});

test("a human session permission grant stays local even when execution rules are shared", async () => {
  const input = { permissions: { file_system: { write: ["/release/approved.txt"] } }, reason: "Publish report" };
  const { session: source } = await callFixture(input, "request_permissions");
  const sourceExecutor = createTestExecutor("ask-for-approval");
  const siblingExecutor = createTestExecutor("ask-for-approval", {
    readExecPolicyRules: async () => sessionExecPolicyRules((await source.load()).view),
  });
  try {
    const plan = await sourceExecutor.freezePlan((await source.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "permission-grant");
    await execution(source, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    await respond(source, plan, "accept", "grant-session", "session");
    const owner = execution(source, 1);
    await owner.beginModelRun({ stepNumber: 1, settingsRevision: 1, modelId: "model" });
    await owner.recordModelRun({
      stepNumber: 1,
      outcome: "completed",
      finishReason: "tool-calls",
      parts: [{ type: "call", call: { callId: "next", ordinal: 0, name: "request_permissions", input } }],
    });
    const granted = (await source.load()).view;
    assert.equal((await sourceExecutor.freezePlan(granted, "next", "policy")).decision.type, "permissions-covered");
    assert.equal((await sourceExecutor.freezePlan(granted, "next", "new-policy")).decision.type, "permission-grant");
    const receipt = JSON.stringify(await projectSessionModelMessages((await source.load()).view));
    assert.match(receipt, /Execution approval records/);
    assert.match(receipt, /decidedBy/);
    assert.match(receipt, /excludes the time spent waiting/);
    const { session: sibling } = await callFixture(input, "request_permissions");
    assert.equal(
      (await siblingExecutor.freezePlan((await sibling.load()).view, "call", "policy")).decision.type,
      "permission-grant",
    );
    assert.equal(
      (await siblingExecutor.freezePlan((await sibling.load()).view, "call", "different-policy")).decision.type,
      "permission-grant",
    );
    assert.equal(Object.keys((await sibling.load()).view.permissionGrants).length, 0);
  } finally {
    await sourceExecutor.close();
    await siblingExecutor.close();
  }
});

for (const optionId of ["accept", "approve-for-session"]) {
  test(`${optionId} never installs a shared execution rule`, async () => {
    const input = {
      command: "touch ./build",
      sandbox_permissions: "require_escalated",
      prefix_rule: ["touch", "./build"],
    };
    const { session: source } = await callFixture(input);
    const { session: child } = await callFixture(input);
    const executor = createTestExecutor("ask-for-approval", {
      // An explicit prompt rule offers the exact, source-session approval instead of a prefix amendment.
      execPolicy:
        optionId === "approve-for-session" ? new ExecPolicy([{ prefix: ["touch"], decision: "prompt" }]) : undefined,
      readExecPolicyRules: async () => sessionExecPolicyRules((await source.load()).view),
    });
    try {
      const plan = await executor.freezePlan((await source.load()).view, "call", "policy");
      assert.equal(plan.decision.type, "approval");
      await execution(source, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
      await respond(source, plan, optionId, "answer");
      assert.deepEqual(sessionExecPolicyRules((await source.load()).view), []);
      assert.equal((await executor.freezePlan((await child.load()).view, "call", "policy")).decision.type, "approval");
    } finally {
      await executor.close();
    }
  });
}

test("an automatic full-command rule is reconstructed from the journal and cannot be widened by response data", async () => {
  const input = { command: "python3 -c 'print(123)'", sandbox_permissions: "require_escalated" };
  const { session: source } = await callFixture(input);
  const executor = createTestExecutor("ask-for-approval");
  try {
    const plan = await executor.freezePlan((await source.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    if (plan.decision.type !== "approval") return;
    assert.deepEqual(plan.decision.request.proposedExecPolicyAmendment, { command: ["python3", "-c", "print(123)"] });
    assert.deepEqual(
      plan.decision.request.options?.map(({ id }) => id),
      ["accept", "approve-execpolicy-amendment", "decline"],
    );
    await execution(source, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    await source.respondToInteraction(
      {
        interactionId: plan.decision.interactionId,
        subjectRevision: 1,
        idempotencyKey: "rule",
        value: {
          optionId: "approve-execpolicy-amendment",
          data: { amendment: { command: ["python3"] } },
        },
      },
      { principal: { type: "user", id: "user" } },
    );
    const restored = createTestExecutor("ask-for-approval", {
      readExecPolicyRules: async () => sessionExecPolicyRules((await source.load()).view),
    });
    try {
      const { session: child } = await callFixture(input);
      assert.equal((await restored.freezePlan((await child.load()).view, "call", "policy")).decision.type, "allow");
      const { session: other } = await callFixture({ ...input, command: "python3 -c 'print(456)'" });
      assert.equal((await restored.freezePlan((await other.load()).view, "call", "policy")).decision.type, "approval");
      assert.deepEqual(sessionExecPolicyRules((await source.load()).view), [
        {
          rule: { prefix: ["python3", "-c", "print(123)"], decision: "allow", bypassSandbox: true },
          policyRevision: "policy",
        },
      ]);
    } finally {
      await restored.close();
    }
  } finally {
    await executor.close();
  }
});

test("a response cannot introduce an execution rule without a frozen proposal", async () => {
  const { session } = await callFixture({ command: 'touch "$TARGET"', sandbox_permissions: "require_escalated" });
  const executor = createTestExecutor("ask-for-approval");
  try {
    const plan = await executor.freezePlan((await session.load()).view, "call", "policy");
    assert.equal(plan.decision.type, "approval");
    await execution(session, 1).planCallExecution({ ...executionInput(plan), decision: plan.decision });
    await assert.rejects(respond(session, plan, "approve-execpolicy-amendment", "forged-rule"), /approval response/);
    assert.deepEqual(sessionExecPolicyRules((await session.load()).view), []);
  } finally {
    await executor.close();
  }
});

import type { RuntimeHostOperationRecord, RuntimeHostOperationStore } from "../hosts/fenced/storage.js";
class MemoryOperationStore implements RuntimeHostOperationStore {
  readonly records = new Map<string, RuntimeHostOperationRecord>();
  async dispatchHostOperation(_sessionId: string, operation: RuntimeHostOperationRecord) {
    const existing = this.records.get(operation.operationId);
    if (existing) return { admitted: false, operation: existing };
    this.records.set(operation.operationId, operation);
    return { admitted: true, operation };
  }
  async settleHostOperation(
    _sessionId: string,
    operationId: string,
    owner: Pick<RuntimeHostOperationRecord, "hostExecutionId" | "hostIncarnation">,
    settlement: Pick<RuntimeHostOperationRecord, "state" | "output" | "modelOutput" | "error" | "endedAt">,
  ) {
    const existing = this.records.get(operationId);
    if (!existing) throw new Error("operation was not started");
    if (existing.hostExecutionId !== owner.hostExecutionId || existing.hostIncarnation !== owner.hostIncarnation)
      throw new Error("host operation terminal write lost physical owner fencing");
    const next = { ...existing, ...settlement };
    this.records.set(operationId, next);
    return next;
  }
  async loadHostOperation(_sessionId: string, operationId: string) {
    return this.records.get(operationId) ?? null;
  }
}

import { z } from "zod";

import { driveKernel } from "../execution/core/kernel-host.js";
import { buildAgentToolRouter } from "./core/catalog.js";
import { ModelCatalog } from "./core/loadout.js";
import { defineAgentTool } from "./core/manifest.js";
import { toolCompleted, toolRunning } from "./core/outcome.js";
import { ToolRegistryHost } from "./registry.js";

async function probe(names: string[], freeze?: string, cancel = false) {
  const trace: string[] = [];
  const previews: unknown[] = [];
  const journal = new MemoryJournal();
  const session = new StoredRuntimeSession("test", journal);
  await session.transition({ at: new Date().toISOString(), commitId: "open" }, () =>
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "requester", principal: { type: "user", id: "user" } }),
      fact("turn.started", { cause: { deliveryId: "requester" }, follows: null, turnId: "turn" }),
      fact("delivery.consumed", { deliveryId: "requester", turnId: "turn", parts: [] }),
    ]),
  );
  const barrier = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const gate = barrier(),
    started = barrier();
  const abort = new AbortController();
  const plane = createTestExecutor("ask-for-approval");
  await using resources = new AsyncDisposableStack();
  const manifests = [...new Set(names)].map((name) => {
    if (name === "program__steps") {
      return defineExtension({
        namespace: "program",
        version: "1.0.0",
        displayName: "Program",
        description: "Program",
        instructions: "Run steps.",
        activate: () => {},
        tools: [
          {
            name: "steps",
            description: "Steps",
            effect: "read",
            inputSchema: { type: "object" },
            async execute(_args, _ctx, _signal, { reportProgress: report }) {
              report?.({ progress: 0, message: "checking" });
              return "done";
            },
          },
        ],
      })
        .mount(undefined)
        .bind(resources, abort.signal)[0]!;
    }
    return defineAgentTool(
      name,
      {
        description: name,
        inputSchema: z.object({}),
        execute:
          name === "test_stream"
            ? async function* () {
                yield toolRunning({ progress: 1 });
                yield toolRunning({ progress: 2 });
                yield toolCompleted("final output");
              }
            : async (_args, options) => {
                trace.push("start:" + options.toolCallId);
                if (freeze === options.toolCallId) {
                  started.resolve();
                  await gate.promise;
                  options.abortSignal?.throwIfAborted();
                }
                trace.push("done:" + options.toolCallId);
                if (name === "invalid_number") return { rating: NaN };
                if (name === "bigint") return { rating: 7n };
                return "ok";
              },
        ...(name === "invalid_model"
          ? { toModelOutput: () => ({ type: "json", value: { result: 7n } }) as never }
          : {}),
      },
      {
        source: "builtin",
        trust: "closed",
        capability: name === "send_message" ? "delegation" : "external",
        execution: "inline",
        effect: name === "test_read" ? "read" : "write",
      },
      { summary: name, parallelizable: name === "test_read" },
    );
  });
  const catalog = buildAgentToolRouter(manifests, []);
  const loadout = new ModelCatalog(catalog);
  const digest = (await loadout.project((await session.load()).view)).digest;
  const exec = new HostTransitions(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    digest,
    "policy",
    "workspace",
    "generation",
    "ask-for-approval",
    testEnvironment,
  );
  await exec.beginModelRun({ modelId: "test", settingsRevision: 1, stepNumber: 0 });
  await exec.recordModelRun({
    outcome: "completed",
    finishReason: "tool-calls",
    stepNumber: 0,
    parts: names.map((name, ordinal) => ({
      type: "call",
      call: { name, input: {}, ordinal, callId: name + ordinal, toolMetadata: catalog.tools[name].metadata },
    })),
  });
  const store = new MemoryOperationStore();
  const registry = new ToolRegistryHost({
    catalog: loadout,
    publishChunk(chunk) {
      previews.push(chunk);
    },
    operations: new OperationRegistry("test", store),
    invocation: plane.tools,
    async messages() {
      return [];
    },
    executionOptions({ callId, signal }) {
      return {
        toolCallId: callId,
        abortSignal: signal,
        messages: [],
        context: { sessionId: "test", attemptEpoch: "1" },
      };
    },
  });
  const loadView = async () => (await session.load()).view;
  const { view, currentSettingsRevision } = await session.load();
  const action = driveKernel(view);
  assert.equal(action.type, "execute-calls");
  const outcome = plane
    .execute(action.callIds, "turn", { action, view, currentSettingsRevision, signal: abort.signal }, registry, {
      loadView,
      bindExecution: async (_turnId, _view, callId) => {
        trace.push("bind:" + callId);
        return exec;
      },
    })
    .then(
      (v) => v,
      (err) => "rejected:" + String(err.message),
    );
  let middle: SessionView | undefined;
  if (freeze) {
    await started.promise;
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    middle = await loadView();
    if (cancel) abort.abort(new Error("cancel"));
    gate.resolve();
  }
  const result = await outcome;
  const end = await loadView();
  await plane.close();
  return { result, middle, end, trace, store, previews };
}
test("running tool outputs are previews and only the final SDK result enters the journal and host store", async () => {
  const { previews, store, end } = await probe(["test_stream"]);
  assert.deepEqual(
    previews,
    [1, 2].map((progress) => ({
      type: "tool-output-available",
      toolCallId: "test_stream0",
      preliminary: true,
      output: { ok: true, status: "running", progress: { progress } },
    })),
  );
  assert.equal(store.records.size, 1);
  assert.deepEqual(end.calls.test_stream0?.output, { ok: true, status: "completed", data: "final output" });
  const messages = JSON.stringify(await projectSessionModelMessages(end));
  assert.doesNotMatch(messages, /progress/);
  assert.equal(messages.split("final output").length, 2);
});
test("an admitted extension can preview progress without adding journal facts or model results", async () => {
  const { previews, store, end } = await probe(["program__steps"]);
  assert.deepEqual(previews, [
    {
      type: "tool-output-available",
      toolCallId: "program__steps0",
      preliminary: true,
      output: { ok: true, status: "running", progress: { progress: 0, message: "checking" } },
    },
  ]);
  assert.equal(store.records.size, 1);
  assert.deepEqual(end.calls.program__steps0?.output, { ok: true, status: "completed", data: "done" });
  assert.doesNotMatch(JSON.stringify(await projectSessionModelMessages(end)), /checking/);
});
test("journal-native controls queue behind physical writes and leave no host evidence", async () => {
  const { trace, store, end } = await probe(["test_write", "send_message"]);
  assert.deepEqual(
    trace.filter((event) => event.startsWith("done:")),
    ["done:test_write0", "done:send_message1"],
  );
  assert.deepEqual([...store.records.keys()], ["test_write0"]);
  assert.equal(Object.values(end.effects)[0].inputDigest, store.records.get("test_write0")?.inputDigest);
});
test("only the prefix of compatible calls is prepared before a pending exclusive call", async () => {
  const { middle, trace } = await probe(["test_read", "test_read", "test_write", "test_read"], "test_read0");
  assert.equal(middle?.calls.test_read0?.status, "running");
  assert.equal(middle?.calls.test_read1?.status, "settled");
  assert.equal(middle?.calls.test_write2?.status, "requested");
  assert.equal(middle?.calls.test_read3?.status, "requested");
  assert.deepEqual(
    trace.filter((event) => event.startsWith("done:")),
    ["done:test_read1", "done:test_read0", "done:test_write2", "done:test_read3"],
  );
});
test("cancellation in the admission queue leaves the later call untouched", async () => {
  const { end, trace } = await probe(["test_write", "test_write"], "test_write0", true);
  assert.equal(end.calls.test_write1?.status, "requested");
  assert.equal(
    trace.some((event) => event.endsWith("test_write1")),
    false,
  );
  assert.deepEqual(
    Object.values(end.attempts).map((row) => row.callId),
    ["test_write0"],
  );
});
test("authority approved in a different workspace generation cannot start an attempt", async () => {
  const { session } = await callFixture({ command: "echo testing", sandbox_permissions: "require_escalated" });
  const plane = createTestExecutor("ask-for-approval");
  const plan = await plane.freezePlan((await session.load()).view, "call", "policy");
  const planned = executionInput(plan);
  await execution(session, 1).planCallExecution({ ...planned, decision: plan.decision });
  await respond(session, plan, "accept", "accept-plan");
  const changedOwner = execution(session, 2, "policy", "current-generation");
  const frozen = await plane.freezePlan((await session.load()).view, "call", "policy");
  const resumed = executionInput(frozen);
  await changedOwner.planCallExecution({ ...resumed, decision: frozen.decision });
  const { view } = await session.load();
  assert.equal(view.calls.call?.outcome, "rejected");
  assert.deepEqual(view.attempts, {});
  await plane.close();
});

test("unserializable tool results fail before completing the host receipt", async () => {
  for (const name of ["invalid_number", "bigint"]) {
    const { store, end } = await probe([name]);
    assert.equal(store.records.get(name + "0")?.state, "failed");
    assert.equal(end.calls[name + "0"]?.outcome, "failed");
    assert.match(end.calls[name + "0"]?.error?.message ?? "", /non-JSON-serializable/);
  }
  const { store, end } = await probe(["invalid_model"]);
  assert.equal(store.records.get("invalid_model0")?.state, "completed");
  assert.equal(end.calls.invalid_model0?.modelOutput?.type, "error-text");
});
