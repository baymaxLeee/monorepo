// Keep each call in the scheduler until its final receipt is committed.
import type { SessionView } from "#protocol/session-projection/tables.js";

import type {
  RuntimeCallExecutionInput,
  RuntimeCallExecutionSettlement,
  HostTransitions,
} from "../../harness/session-machine/host-transitions.js";
import type { ToolPlan } from "../../tools/orchestrator.js";
import { ToolExecutionScheduler } from "../../tools/parallel.js";
import { sandboxDeniedSettlement } from "../../tools/runtimes/escalation.js";
import type { SessionProgramScope } from "../session/turn-step-types.js";

export interface CallExecutionDependencies {
  bindExecution(turnId: string, view: Readonly<SessionView>, callId: string): Promise<HostTransitions>;
  loadView(): Promise<Readonly<SessionView>>;
}

interface ExecuteCallsOptions extends CallExecutionDependencies {
  supportsParallel(callId: string): boolean;
  plan(callId: string, scope: SessionProgramScope, execution: HostTransitions): Promise<ToolPlan>;
}

export async function executeCalls(
  callIds: readonly string[],
  turnId: string,
  scope: SessionProgramScope,
  options: ExecuteCallsOptions,
) {
  const scheduler = new ToolExecutionScheduler();
  const failed = new AbortController();
  const admission = scope.signal ? AbortSignal.any([scope.signal, failed.signal]) : failed.signal;
  const calls = callIds.map((callId) => ({ callId, parallel: options.supportsParallel(callId) }));
  const runCall = ({ callId, parallel }: (typeof calls)[number]) =>
    scheduler.run(
      parallel,
      async () => {
        try {
          const view = await options.loadView();
          admission.throwIfAborted();
          const call = view.calls[callId];
          if (call?.status !== "requested") throw new Error("Tool admission requires a requested Call");
          const execution = await options.bindExecution(turnId, view, callId);
          const plan = await options.plan(callId, { ...scope, view }, execution);
          admission.throwIfAborted();
          if (plan.execution.callId !== callId) throw new Error("Plan changed its issuing Call");
          if (plan.invokeJournal) {
            await runJournalCall(execution, plan, call.capability.name, scope.signal, options);
            return;
          }
          const input = executionInput(execution, view, plan.execution);
          const { decision } = plan;
          if (
            (decision.type === "approval" || decision.type === "permission-grant") &&
            !view.interactions[decision.interactionId]
          ) {
            return { input, decision };
          }
          if (call.executionOwner === "client" && decision.type === "allow") {
            await execution.admitClientExecution({ ...input, effectInput: plan.effectInput });
            return;
          }
          await execution.planCallExecution({ ...input, decision });
          const current = await options.loadView();
          if (current.attempts[input.attemptId!]?.status === "running")
            await runClearedToolCall(execution, plan, input, scope.signal);
          return;
        } catch (error) {
          failed.abort(error);
          throw error;
        }
      },
      admission,
    );

  const finished = await Promise.allSettled(calls.map(runCall));
  const rejected = finished.find((entry) => entry.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
  // Yield questions in issuance order only after peers have settled.
  for (const entry of finished) {
    if (entry.status !== "fulfilled" || !entry.value) continue;
    scope.signal?.throwIfAborted();
    const { input, decision } = entry.value;
    // Ready peers can publish a different workspace. The approval describes
    // the generation the person will actually review.
    const execution = await options.bindExecution(turnId, await options.loadView(), input.callId);
    scope.signal?.throwIfAborted();
    await execution.planCallExecution({ ...input, decision });
  }
}

async function runJournalCall(
  execution: HostTransitions,
  plan: ToolPlan,
  toolName: string,
  signal: AbortSignal | undefined,
  options: CallExecutionDependencies,
) {
  const { callId } = plan.execution;
  if (plan.decision.type !== "allow") {
    const reason =
      plan.decision.type === "deny"
        ? plan.decision.reason
        : "Journal-native controls cannot suspend behind execution approval";
    await execution.settleCallWithoutExecution({
      callId,
      outcome: "rejected",
      source: "policy",
      error: { code: "JOURNAL_NATIVE_CALL_REJECTED", message: reason },
      modelOutput: { type: "execution-denied", reason },
    });
    return;
  }
  const terminal = await plan.invokeJournal!(signal);
  if ((await options.loadView()).calls[callId]?.status === "settled") return;
  const settlement = completedSettlement(callId, toolName, terminal.output, terminal.modelOutput);
  await execution.settleCallWithoutExecution({
    ...settlement,
    outcome: settlement.outcome === "completed" ? "completed" : "failed",
    source: "journal-native",
  });
}

async function runClearedToolCall(
  execution: HostTransitions,
  plan: ToolPlan,
  input: RuntimeCallExecutionInput,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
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
    return;
  }
  if (claim.type !== "claimed") return;
  const permit = await execution.permitCallExecution(input);
  signal?.throwIfAborted();
  const result = await plan.execute(permit, signal, async (evidence) => {
    await execution.dispatchCallEffect(input, evidence);
  });
  await execution.settleCallExecution({ ...result, attemptId: input.attemptId, effectId: input.effectId });
}

function executionInput(
  execution: HostTransitions,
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

export function completedSettlement(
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
