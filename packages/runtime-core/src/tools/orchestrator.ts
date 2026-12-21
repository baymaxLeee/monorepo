import { approvalCacheKeyDigest } from "#protocol/session-events/families/approval.js";

import { sessionExecPolicyRules, type ReadExecPolicyRules } from "../agent/exec-policy-rules.js";
import { ExecPolicy } from "../exec-policy.js";
import { freezeToolResultOutput } from "../execution/ai-sdk-values.js";
import type { AuthorizationMode } from "../execution/policy/authorization-mode.js";
import { ToolPolicy, type ToolPolicySettings } from "../execution/policy/tool-policy.js";
import type { SessionProgramScope } from "../execution/session/turn-step-types.js";
import {
  completedSettlement,
  executeCalls,
  type CallExecutionDependencies,
} from "../execution/tool-port/call-executor.js";
import { acceptedCallApproval } from "../harness/clearance.js";
import { errorInfo } from "../harness/facts.js";
import { activePermissionGrants } from "../harness/hitl/permissions.js";
import type {
  RuntimeCallExecutionInput,
  RuntimeCallExecutionSettlement,
  HostTransitions,
} from "../harness/session-machine/host-transitions.js";
import { frozenSnapshot, canonicalDigest } from "../protocol/canonical.js";
import { APPROVAL_SESSION_OPTION_ID, APPROVAL_RULE_OPTION_ID } from "../protocol/session-events/families/approval.js";
import { isObject } from "../protocol/session-events/json.js";
import { callTurn } from "../protocol/session-projection/selectors.js";
import type { EffectRow, SessionView } from "../protocol/session-projection/tables.js";
import type { TurnServices } from "../unified-exec/turn-services.js";
import type { HostDispatchEvidence } from "./executed-tool-calls.js";
import type { ApprovalReviewer } from "./guardian/reviewer.js";
import { assertPermittedAction, type ExecutionPermit, type ExecutionPolicyDecision } from "./permit.js";
import { ToolInvocation, type NetworkConnectionReview } from "./runtimes/invocation.js";
import { planToolCall } from "./spec-plan.js";

export interface ToolRuntime {
  readonly callId: string;
  readonly toolName: string;
  readonly policyRevision: string;
  readonly authorizationMode: AuthorizationMode;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  invoke?(
    input: unknown,
    permit: ExecutionPermit,
    signal: AbortSignal | undefined,
    dispatched: (evidence: HostDispatchEvidence) => Promise<void>,
  ): Promise<{ readonly output: unknown; readonly modelOutput: RuntimeCallExecutionSettlement["modelOutput"] }>;
  invokeJournal?(
    input: unknown,
    signal: AbortSignal | undefined,
  ): Promise<
    { readonly output: unknown; readonly modelOutput: RuntimeCallExecutionSettlement["modelOutput"] } | undefined
  >;
}

export interface ToolPlan {
  readonly execution: RuntimeCallExecutionInput;
  readonly decision: ExecutionPolicyDecision;
  readonly effectInput: unknown;
  invokeJournal?(signal?: AbortSignal): ReturnType<NonNullable<ToolRuntime["invokeJournal"]>>;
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

export interface ExecutionHost {
  supportsParallel(callId: string, view: SessionView): boolean;
  resolveCall(callId: string, scope: SessionProgramScope, execution: HostTransitions): Promise<ToolRuntime>;
  inspectEffect(effect: EffectRow, scope: SessionProgramScope): Promise<EffectInspection>;
}

/**
 * The single semantic owner for a runtime-owned Call. Hosts resolve physical
 * implementations and inspect operation evidence; they do not plan, approve,
 * normalize, settle, retry, or reconcile Calls.
 */
export interface ExecutionPlane {
  readonly tools: ToolInvocation;
  stopProcesses(): Promise<void>;
  activateAuthorizationMode(mode: AuthorizationMode): Promise<void>;
  freezePlan(
    view: Readonly<SessionView>,
    callId: string,
    policyRevision: string,
    mode?: AuthorizationMode,
  ): ReturnType<ToolOrchestrator["freezePlan"]>;
  plan(view: Readonly<SessionView>, runtime: ToolRuntime): Promise<ToolPlan>;
  execute(
    callIds: readonly string[],
    turnId: string,
    scope: SessionProgramScope,
    host: ExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<"progressed" | "waiting">;
  reconcile(
    effect: EffectRow,
    scope: SessionProgramScope,
    host: ExecutionHost,
    execution: HostTransitions,
  ): Promise<"running" | "settled">;
  close(): Promise<void> | undefined;
}

export interface ExecutionPlaneSettings extends ToolPolicySettings {
  readonly readExecPolicyRules?: ReadExecPolicyRules;
  readonly turnServices?: TurnServices;
  readonly approvalReviewer?: ApprovalReviewer;
}

class ToolOrchestrator implements ExecutionPlane {
  readonly tools: ToolInvocation;
  private mode: AuthorizationMode;

  constructor(
    private readonly settings: ExecutionPlaneSettings,
    reviewNetwork?: NetworkConnectionReview,
  ) {
    this.mode = settings.authorizationMode;
    this.tools = new ToolInvocation(settings.turnServices, settings.fileSystemPolicy?.workingDirectory, reviewNetwork);
  }

  stopProcesses() {
    return this.tools.services.stopProcesses();
  }

  async activateAuthorizationMode(mode: AuthorizationMode) {
    this.tools.assertOpen();
    if (this.mode === mode) return;
    await this.stopProcesses();
    this.mode = mode;
  }

  async freezePlan(view: Readonly<SessionView>, callId: string, policyRevision: string, mode?: AuthorizationMode) {
    this.tools.assertOpen();
    const call = view.calls[callId];
    if (!call || call.status === "settled") throw new Error(`Call ${callId} cannot execute`);
    const operationId = callId;
    const turnId = callTurn(view, call);
    if (!turnId) throw new Error("Call has no issuing Turn");
    const approved =
      acceptedCallApproval(view, callId) ??
      Object.values(view.interactions).find(
        (row) => row.status === "open" && row.request.kind === "approval" && row.approvalPlan?.callId === callId,
      );
    const frozen = approved?.approvalPlan;
    // Only a new command can consume tree-wide rule amendments. Every call
    // still validates its local grants and the authority of a frozen plan.
    let { execPolicy } = this.settings;
    if (!frozen && call.capability.name === "bash" && isObject(call.input) && "command" in call.input) {
      const amendments = [...sessionExecPolicyRules(view), ...((await this.settings.readExecPolicyRules?.()) ?? [])];
      const rules = amendments.filter((entry) => entry.policyRevision === policyRevision).map((entry) => entry.rule);
      if (rules.length) execPolicy = (execPolicy ?? new ExecPolicy()).withRules(rules);
    }
    const policy = new ToolPolicy(
      { ...this.settings, execPolicy },
      mode ?? this.mode,
      activePermissionGrants(view, turnId, policyRevision),
    );
    if (
      frozen &&
      (frozen.policyRevision !== policyRevision ||
        frozen.authorizationMode !== policy.mode ||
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
        policyRevision,
      },
      policy,
      this.tools.services.commands,
      this.settings.approvalReviewer,
    );
    if (
      plan.decision.type === "approval" &&
      plan.decision.request.options?.some(
        ({ id }) => id === APPROVAL_SESSION_OPTION_ID || id === APPROVAL_RULE_OPTION_ID,
      )
    ) {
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

  async plan(view: Readonly<SessionView>, runtime: ToolRuntime): Promise<ToolPlan> {
    const frozen = await this.freezePlan(view, runtime.callId, runtime.policyRevision, runtime.authorizationMode);
    return {
      execution: {
        callId: runtime.callId,
        authority: frozen.authority,
        action: frozen.action,
        effectClass: runtime.effectClass,
        operationId: frozen.operationId,
        policy: frozen.policyRevision,
      },
      decision: frozen.decision,
      effectInput: { toolName: runtime.toolName, input: frozen.input },
      invokeJournal: runtime.invokeJournal ? (signal) => runtime.invokeJournal!(frozen.input, signal) : undefined,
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
          const failure = errorInfo(error, "TOOL_EXECUTION_FAILED");
          if (failure.code === "HOST_RESULT_UNCONFIRMED") {
            return { callId: runtime.callId, outcome: "unknown", error: failure };
          }
          return {
            callId: runtime.callId,
            outcome: signal?.aborted ? "interrupted" : "failed",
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
    host: ExecutionHost,
    dependencies: CallExecutionDependencies,
  ): Promise<"progressed" | "waiting"> {
    await executeCalls(callIds, turnId, scope, {
      ...dependencies,
      supportsParallel: (callId) => host.supportsParallel(callId, scope.view),
      plan: async (callId, current, execution) => {
        const runtime = await host.resolveCall(callId, current, execution);
        return this.plan(current.view, runtime);
      },
    });
    return "progressed";
  }

  async reconcile(
    effect: EffectRow,
    scope: SessionProgramScope,
    host: ExecutionHost,
    execution: HostTransitions,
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
        settlement = { callId: effect.callId, outcome: "unknown", error: inspection.reason };
        break;
    }
    await execution.settleCallExecution({ ...settlement, attemptId: effect.attemptId, effectId: effect.effectId });
    return "settled";
  }

  close() {
    return this.tools.close();
  }
}

export function createExecutionPlane(
  settings: ExecutionPlaneSettings,
  reviewNetwork?: NetworkConnectionReview,
): ExecutionPlane {
  return new ToolOrchestrator(settings, reviewNetwork);
}
