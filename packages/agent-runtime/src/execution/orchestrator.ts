import type { ModelMessage } from "ai";

import { frozenSnapshot, canonicalDigest } from "../protocol/canonical.js";
import { callTurn } from "../protocol/session-projection/selectors.js";
import type { EffectRow, SessionView } from "../protocol/session-projection/tables.js";
import type {
  RuntimeCallExecutionInput,
  RuntimeCallExecutionSettlement,
  SessionExecution,
} from "../session/execution.js";
import { acceptedCallApproval, approvalCacheKeyDigest } from "../session/machine/clearance.js";
import { activePermissionGrants } from "../session/machine/permissions.js";
import type { SessionProgramScope } from "../session/program/ports.js";
import { freezeToolResultOutput } from "./ai-sdk-values.js";
import type { ApprovalReviewer } from "./approval/reviewer.js";
import { assertPermittedAction, type ExecutionPermit, type ExecutionPolicyDecision } from "./authorization/permit.js";
import type { HostDispatchEvidence } from "./operation-registry.js";
import { planToolCall } from "./planning/plan.js";
import type { AuthorizationMode } from "./policy/authorization-mode.js";
import { ToolPolicy, type ToolPolicySettings } from "./policy/tool-policy.js";
import { sandboxDeniedSettlement } from "./sandbox/escalation.js";
import { CodexToolInvocation, type NetworkConnectionReview } from "./tools/invocation.js";
import type { CodexSessionServices } from "./unified-exec/session-services.js";

export interface CodexToolRuntime {
  readonly callId: string;
  readonly toolName: string;
  readonly messages: readonly ModelMessage[];
  readonly policyRevision: string;
  readonly authorizationMode: AuthorizationMode;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  readonly concurrency: "shared" | "exclusive";
  readonly executionKind: "physical" | "journal-native";
  readonly policyReviewChangeId?: string;
  invoke?(
    input: unknown,
    permit: ExecutionPermit,
    signal: AbortSignal | undefined,
    dispatched: (evidence: HostDispatchEvidence) => Promise<void>,
  ): Promise<{ readonly output: unknown; readonly modelOutput: RuntimeCallExecutionSettlement["modelOutput"] }>;
  invokeJournal?(
    input: unknown,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly output: unknown; readonly modelOutput: RuntimeCallExecutionSettlement["modelOutput"] }>;
}

export interface CodexToolPlan {
  readonly execution: RuntimeCallExecutionInput;
  readonly decision: ExecutionPolicyDecision;
  readonly effectInput: unknown;
  readonly concurrency: "shared" | "exclusive";
  execute(
    permit: ExecutionPermit,
    signal: AbortSignal | undefined,
    dispatched: (evidence: HostDispatchEvidence) => Promise<void>,
  ): Promise<RuntimeCallExecutionSettlement>;
}

export type EffectInspection =
  | { readonly state: "not-started" }
  | { readonly state: "running"; readonly hostExecutionId: string }
  | { readonly state: "completed"; readonly output?: unknown; readonly modelOutput?: unknown }
  | { readonly state: "failed"; readonly error: { readonly code: string; readonly message: string } }
  | { readonly state: "cancelled"; readonly reason?: string }
  | { readonly state: "unknown"; readonly reason: { readonly code: string; readonly message: string } };

export interface CodexExecutionHost {
  resolveCall(callId: string, scope: SessionProgramScope): Promise<CodexToolRuntime>;
  inspectEffect(effect: EffectRow, scope: SessionProgramScope): Promise<EffectInspection>;
}

interface CallExecutionDependencies {
  bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecution>;
  loadView(): Promise<Readonly<SessionView>>;
  releaseWorkspaceForApproval?(): Promise<void>;
  workspaceAttached?: boolean;
}

function errorInfo(error: unknown, code = "TOOL_EXECUTION_FAILED") {
  return error instanceof Error
    ? { code, message: error.message, name: error.name }
    : { code, message: typeof error === "string" ? error : String(error) };
}

function completedSettlement(
  callId: string,
  toolName: string,
  output: unknown,
  modelOutput: RuntimeCallExecutionSettlement["modelOutput"] | undefined,
): RuntimeCallExecutionSettlement {
  if (modelOutput === undefined) {
    return {
      callId,
      outcome: "unknown",
      error: {
        code: "HOST_OPERATION_MODEL_OUTPUT_MISSING",
        message: "Completed host evidence has no frozen model output",
      },
    };
  }
  const denial = sandboxDeniedSettlement(toolName, output);
  if (denial !== undefined) return { callId, ...denial, physicalOutcome: "completed", modelOutput };
  const failure = output && typeof output === "object" && "ok" in output && output.ok === false;
  const reason = failure && "error" in output ? output.error : undefined;
  const modelFailed = modelOutput.type === "error-text" || modelOutput.type === "error-json";
  return {
    callId,
    physicalOutcome: "completed",
    outcome: failure || modelFailed ? "failed" : "completed",
    output,
    ...(failure || modelFailed
      ? {
          error: {
            code:
              reason && typeof reason === "object" && "code" in reason && typeof reason.code === "string"
                ? reason.code
                : "TOOL_RESULT_FAILED",
            message:
              reason && typeof reason === "object" && "message" in reason && typeof reason.message === "string"
                ? reason.message
                : modelOutput.type === "error-text"
                  ? modelOutput.value
                  : "Tool returned an unsuccessful result",
          },
        }
      : {}),
    modelOutput,
  };
}

/**
 * The single semantic owner for a runtime-owned Call. Hosts resolve physical
 * implementations and inspect operation evidence; they do not plan, approve,
 * normalize, settle, retry, or reconcile Calls.
 */
export interface CodexExecutionPlane {
  readonly tools: CodexToolInvocation;
  activateAuthorizationMode(mode: AuthorizationMode): Promise<void>;
  freezePlan(
    view: Readonly<SessionView>,
    callId: string,
    messages: readonly ModelMessage[],
    policyRevision: string,
    mode?: AuthorizationMode,
  ): ReturnType<CodexToolOrchestrator["freezePlan"]>;
  plan(view: Readonly<SessionView>, runtime: CodexToolRuntime): Promise<CodexToolPlan>;
  execute(
    callIds: readonly string[],
    turnId: string,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<"progressed" | "waiting">;
  dispatchClient(
    callIds: readonly string[],
    turnId: string,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<void>;
  reconcile(
    effect: EffectRow,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    execution: SessionExecution,
  ): Promise<"running" | "settled">;
  close(): Promise<void> | undefined;
}

export interface CodexExecutionPlaneSettings extends ToolPolicySettings {
  readonly sessionServices?: CodexSessionServices;
  readonly approvalReviewer?: ApprovalReviewer;
}

class CodexToolOrchestrator implements CodexExecutionPlane {
  readonly tools: CodexToolInvocation;
  private policy: ToolPolicy;

  constructor(
    private readonly settings: CodexExecutionPlaneSettings,
    reviewNetwork?: NetworkConnectionReview,
  ) {
    this.policy = new ToolPolicy(settings, settings.authorizationMode);
    this.tools = new CodexToolInvocation(
      settings.sessionServices,
      () => this.policy.profile,
      settings.fileSystemPolicy?.workingDirectory,
      reviewNetwork,
    );
  }

  async activateAuthorizationMode(mode: AuthorizationMode) {
    this.tools.assertOpen();
    if (this.policy.mode === mode) return;
    const policy = new ToolPolicy(this.settings, mode);
    await this.tools.services.stopProcesses();
    this.policy = policy;
  }

  async freezePlan(
    view: Readonly<SessionView>,
    callId: string,
    messages: readonly ModelMessage[],
    policyRevision: string,
    mode?: AuthorizationMode,
  ) {
    this.tools.assertOpen();
    const call = view.calls[callId];
    if (!call || call.status === "settled") throw new Error(`Call ${callId} cannot execute`);
    const operationId = callId;
    if (mode !== undefined) await this.activateAuthorizationMode(mode);
    const turnId = callTurn(view, call);
    if (!turnId) throw new Error("Call has no issuing Turn");
    this.policy = new ToolPolicy(this.settings, this.policy.mode, activePermissionGrants(view, turnId));
    const approved = acceptedCallApproval(view, callId);
    const frozen = approved?.approvalPlan;
    if (
      frozen &&
      (frozen.policyRevision !== policyRevision ||
        frozen.authorizationMode !== this.policy.mode ||
        (approved?.expiresAt !== undefined && Date.parse(approved.expiresAt) <= Date.now()))
    ) {
      return frozenSnapshot({
        action: frozen.action,
        authority: frozen.authority,
        input: call.input ?? {},
        policyRevision,
        operationId,
        decision: {
          type: "deny" as const,
          policy: policyRevision,
          reason: "Approval expired or its execution policy changed. Issue a new Call for the current authority.",
        },
      });
    }
    if (approved && frozen) {
      return frozenSnapshot({
        action: frozen.action,
        authority: frozen.authority,
        input: call.input ?? {},
        policyRevision: frozen.policyRevision,
        operationId,
        decision: {
          type: "approval" as const,
          interactionId: approved.interactionId,
          subjectRevision: approved.subjectRevision,
          request: approved.request,
          expiresAt: approved.expiresAt,
        },
      });
    }
    const plan = await planToolCall(
      {
        callId,
        toolName: call.capability.name,
        input: call.input ?? {},
        toolMetadata: call.capability.metadata,
        messages,
        policyRevision,
      },
      this.policy,
      this.tools.services.commands,
      this.settings.approvalReviewer,
    );
    if (plan.decision.type === "approval") {
      const cacheKeyDigest = approvalCacheKeyDigest({
        actionDigest: canonicalDigest(plan.action),
        authorityDigest: canonicalDigest(plan.authority),
        toolName: call.capability.name,
      });
      const cached = Object.values(view.approvalGrants).some(
        (grant) =>
          grant.status === "active" &&
          grant.cacheKeyDigest === cacheKeyDigest &&
          grant.policyRevision === policyRevision &&
          (grant.expiresAt === undefined || Date.parse(grant.expiresAt) > Date.now()),
      );
      if (cached) {
        return { ...plan, policyRevision, operationId, decision: { type: "allow" as const, policy: policyRevision } };
      }
    }
    return { ...plan, policyRevision, operationId };
  }

  async plan(view: Readonly<SessionView>, runtime: CodexToolRuntime): Promise<CodexToolPlan> {
    const frozen = await this.freezePlan(
      view,
      runtime.callId,
      runtime.messages,
      runtime.policyRevision,
      runtime.authorizationMode,
    );
    return {
      execution: {
        callId: runtime.callId,
        ...(runtime.policyReviewChangeId ? { policyReviewChangeId: runtime.policyReviewChangeId } : {}),
        authority: frozen.authority,
        action: frozen.action,
        effectClass: runtime.effectClass,
        operationId: frozen.operationId,
        policy: frozen.policyRevision,
      },
      decision: frozen.decision,
      effectInput: { toolName: runtime.toolName, input: frozen.input },
      concurrency: runtime.concurrency,
      execute: async (permit, signal, dispatched) => {
        try {
          assertPermittedAction(permit, runtime.callId, frozen);
          if (!runtime.invoke) throw new Error(`Physical tool ${runtime.toolName} has no Host invocation`);
          const terminal = await runtime.invoke(frozen.input, permit, signal, dispatched);
          return completedSettlement(runtime.callId, runtime.toolName, terminal.output, terminal.modelOutput);
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "HOST_OPERATION_ALREADY_DISPATCHED"
          ) {
            throw error;
          }
          const failure = errorInfo(error);
          return {
            callId: runtime.callId,
            outcome:
              failure.code === "HOST_RESULT_UNCONFIRMED" ? "unknown" : signal?.aborted ? "interrupted" : "failed",
            error: failure,
            modelOutput: freezeToolResultOutput({ type: "error-text", value: failure.message }),
          };
        }
      },
    };
  }

  async execute(
    callIds: readonly string[],
    turnId: string,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<"progressed" | "waiting"> {
    const runtimes = await Promise.all(callIds.map((callId) => host.resolveCall(callId, scope)));
    const plans = await Promise.all(runtimes.map((runtime) => this.plan(scope.view, runtime)));
    const approvals: CodexToolPlan[] = [];
    const ready: Array<{ execution: SessionExecution; plan: CodexToolPlan; input: RuntimeCallExecutionInput }> = [];
    const prepare = async (plan: CodexToolPlan) => {
      const execution = await dependencies.bindExecution(turnId, scope.view, plan.execution.callId);
      const input = executionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({ ...input, decision: plan.decision });
      return { execution, plan, input };
    };
    for (let index = 0; index < plans.length; index++) {
      const plan = plans[index]!;
      const runtime = runtimes[index]!;
      if (runtime.executionKind === "journal-native") {
        if (plan.decision.type !== "allow") {
          const execution = await dependencies.bindExecution(turnId, scope.view, plan.execution.callId);
          const reason =
            plan.decision.type === "deny"
              ? plan.decision.reason
              : "Journal-native controls cannot suspend behind execution approval";
          await execution.settleCallWithoutExecution({
            callId: plan.execution.callId,
            outcome: "rejected",
            source: "policy",
            error: {
              code: "JOURNAL_NATIVE_CALL_REJECTED",
              message: reason,
            },
            modelOutput: { type: "execution-denied", reason },
          });
          continue;
        }
        if (!runtime.invokeJournal) throw new Error(`Journal-native tool ${runtime.toolName} has no semantic port`);
        const terminal = await runtime.invokeJournal(scope.view.calls[runtime.callId]?.input ?? {}, scope.signal);
        const current = await dependencies.loadView();
        if (current.calls[runtime.callId]?.status !== "settled") {
          const execution = await dependencies.bindExecution(turnId, current, runtime.callId);
          const settlement = completedSettlement(
            runtime.callId,
            runtime.toolName,
            terminal.output,
            terminal.modelOutput,
          );
          await execution.settleCallWithoutExecution({
            ...settlement,
            outcome: settlement.outcome === "completed" ? "completed" : "failed",
            source: "journal-native",
          });
        }
        continue;
      }
      if (plan.decision.type === "approval" && !scope.view.interactions[plan.decision.interactionId]) {
        approvals.push(plan);
        continue;
      }
      const prepared = await prepare(plan);
      const current = await dependencies.loadView();
      if (current.attempts[prepared.input.attemptId!]?.status === "running") ready.push(prepared);
    }
    const run = async ({ execution, plan, input }: (typeof ready)[number]) => {
      scope.signal?.throwIfAborted();
      const claim = await execution.claimCallEffect({ ...input, effectInput: plan.effectInput });
      if (claim.type === "replay") {
        await execution.settleCallExecution({
          attemptId: input.attemptId,
          callId: input.callId,
          effectId: input.effectId,
          outcome: claim.outcome,
          output: claim.result,
          error: claim.error,
        });
      }
      if (claim.type !== "claimed") return;
      const permit = await execution.permitCallExecution(input);
      const result = await plan.execute(permit, scope.signal, async (evidence) => {
        await execution.dispatchCallEffect(input, evidence);
      });
      await execution.settleCallExecution({ ...result, attemptId: input.attemptId, effectId: input.effectId });
    };
    if (ready.every(({ plan }) => plan.concurrency === "shared")) {
      const results = await Promise.allSettled(ready.map(run));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } else {
      for (const item of ready) await run(item);
    }
    if (!approvals.length) return "progressed";
    scope.signal?.throwIfAborted();
    const current = await dependencies.loadView();
    const release =
      dependencies.releaseWorkspaceForApproval &&
      !Object.values(current.tasks).some((task) => task.status === "running");
    if (release) await dependencies.releaseWorkspaceForApproval!();
    for (const approval of approvals) await prepare(approval);
    return release ? "waiting" : "progressed";
  }

  async dispatchClient(
    callIds: readonly string[],
    turnId: string,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<void> {
    for (const callId of callIds) {
      const execution = await dependencies.bindExecution(turnId, scope.view, callId);
      const plan = await this.plan(scope.view, await host.resolveCall(callId, scope));
      const input = executionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({ ...input, decision: { type: "allow", policy: "kernel-client-dispatch" } });
      await execution.claimCallEffect({ ...input, effectInput: plan.effectInput });
      const permit = await execution.permitCallExecution(input);
      await execution.dispatchCallEffect(input, {
        hostExecutionId: `client:${input.effectId}`,
        hostIncarnation: `client:${turnId}`,
        hostCapabilityDigest: permit.hostCapabilityDigest,
      });
    }
  }

  async reconcile(
    effect: EffectRow,
    scope: SessionProgramScope,
    host: CodexExecutionHost,
    execution: SessionExecution,
  ): Promise<"running" | "settled"> {
    const inspection = await host.inspectEffect(effect, scope);
    let settlement: RuntimeCallExecutionSettlement;
    switch (inspection.state) {
      case "completed":
        settlement = completedSettlement(
          effect.callId,
          scope.view.attempts[effect.attemptId]?.plan.tool.name ?? "unknown",
          inspection.output,
          inspection.modelOutput as RuntimeCallExecutionSettlement["modelOutput"],
        );
        break;
      case "failed":
        settlement = { callId: effect.callId, outcome: "failed", error: inspection.error };
        break;
      case "cancelled":
        settlement = {
          callId: effect.callId,
          outcome: "interrupted",
          error: { code: "HOST_EXECUTION_CANCELLED", message: inspection.reason ?? "Host execution was cancelled" },
        };
        break;
      case "not-started":
        settlement = {
          callId: effect.callId,
          outcome: "interrupted",
          error: { code: "HOST_EXECUTION_NOT_STARTED", message: "The host proved that the operation never started" },
        };
        break;
      case "running":
        return "running";
      case "unknown":
        settlement = {
          callId: effect.callId,
          outcome: "unknown",
          error: inspection.reason,
          modelOutput: {
            type: "error-text",
            value: [
              inspection.reason.message,
              "This operation may already have taken effect. Before repeating it, check whether it already happened.",
            ].join(" "),
          },
        };
        break;
    }
    await execution.settleCallExecution({ ...settlement, attemptId: effect.attemptId, effectId: effect.effectId });
    return "settled";
  }

  close() {
    return this.tools.close();
  }
}

export function createCodexExecutionPlane(
  settings: CodexExecutionPlaneSettings,
  reviewNetwork?: NetworkConnectionReview,
): CodexExecutionPlane {
  return new CodexToolOrchestrator(settings, reviewNetwork);
}

function executionInput(
  execution: SessionExecution,
  view: Readonly<SessionView>,
  input: RuntimeCallExecutionInput,
): RuntimeCallExecutionInput {
  const ordinal = Object.values(view.attempts).filter((attempt) => attempt.callId === input.callId).length + 1;
  return {
    ...input,
    attemptId: execution.attemptId(input.callId, ordinal),
    effectId: execution.effectId(input.callId, ordinal),
  };
}
