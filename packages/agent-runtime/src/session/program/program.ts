import type { RuntimeTurnAttemptOwnership } from "../../execution/journal.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import type { EffectRow, SessionView } from "../../protocol/session-projection/tables.js";
import { RuntimeContextChangeExecution } from "../context-execution.js";
import type { RuntimeCallExecutionInput, RuntimeCallExecutionSettlement, SessionExecution } from "../execution.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { LENGTH_CONTINUATION_PROMPT, decideSessionAction, type SessionAction } from "./decision.js";
import { settleOwnedTurn } from "./finalization.js";
import { sampleWithSteering } from "./generation-steering.js";
import { prepareSessionModelContext } from "./model-context.js";
import type { SessionCallPlan, SessionHostPorts, SessionProgramScope } from "./ports.js";

export type TurnProgramOutcome =
  | { readonly status: "completed" | "waiting" | "cancelled" }
  | { readonly status: "failed"; readonly error: ErrorInfo };

export type SessionProgramStep =
  | { readonly type: "progressed"; readonly action: SessionAction }
  | { readonly type: "waiting" | "recheck"; readonly action: SessionAction };

/**
 * The only lifecycle owner for a durable Session.
 *
 * The Program repeatedly derives one action from the latest canonical
 * projection, commits the semantic boundary, and invokes at most one physical
 * model/effect operation. Hosts provide capabilities, never control flow.
 */
export class SessionProgram {
  constructor(
    private readonly session: StoredRuntimeSession,
    private readonly owner: RuntimeTurnAttemptOwnership,
    private readonly host: SessionHostPorts,
  ) {}

  async next(signal?: AbortSignal): Promise<SessionProgramStep> {
    signal?.throwIfAborted();
    const projection = await this.session.load();
    const turn = projection.view.turns[this.owner.turnId];
    if (!turn) throw new Error("The physical owner has no logical Turn");
    if (turn.status === "settled") {
      const turnId = turn.turnId;
      const action: SessionAction =
        turn.outcome === "completed"
          ? { type: "complete-turn", turnId }
          : turn.outcome === "cancelled"
            ? { type: "cancel-turn", turnId, reason: turn.error?.message ?? "cancelled" }
            : { type: "fail-turn", turnId, error: turn.error ?? { code: "TURN_FAILED", message: "Turn failed" } };
      return { type: "progressed", action };
    }
    const action = decideSessionAction(projection.view, this.host.titleModel !== undefined);
    const scope: SessionProgramScope = { action, signal, view: projection.view };

    switch (action.type) {
      case "wait-interaction":
      case "wait-client":
      case "wait-execution":
      case "wait-tasks": {
        const approvalOnAttachedWorkspace =
          this.host.workspaceAttached &&
          action.type === "wait-interaction" &&
          action.interactionIds.some((id) => scope.view.interactions[id]?.approvalPlan !== undefined);
        if (
          this.host.waitWithDelegatedEnvironment &&
          (approvalOnAttachedWorkspace || Object.values(scope.view.tasks).some((task) => task.status === "running"))
        ) {
          await this.host.waitWithDelegatedEnvironment(scope);
          return { type: "recheck", action };
        }
        return { type: "waiting", action };
      }
      case "receive-task-messages": {
        const { execution } = await this.host.bindExecution(action.turnId, scope.view);
        await execution.receiveTaskMessages(action.deliveryIds);
        return { type: "progressed", action };
      }
      case "apply-steering":
        await this.applySteering(action, scope.view);
        return { type: "progressed", action };
      case "invoke-model":
      case "continue-model":
      case "resume-model":
        await this.invokeModel(action, scope);
        return { type: "progressed", action };
      case "execute-calls":
        return { type: await this.executeCalls(action, scope), action };
      case "dispatch-client":
        await this.dispatchClientCalls(action, scope);
        return { type: "progressed", action };
      case "interrupt-call": {
        const { execution } = await this.host.bindExecution(action.turnId, scope.view);
        await execution.settleCallExecution({
          callId: action.callId,
          attemptId: action.attemptId,
          outcome: "interrupted",
          error: { code: "ATTEMPT_INTERRUPTED", message: "Execution stopped before its effect was claimed." },
        });
        return { type: "progressed", action };
      }
      case "reconcile-effect":
        await this.reconcileEffect(action, scope);
        return { type: "progressed", action };
      case "fail-turn":
      case "cancel-turn": {
        await settleOwnedTurn(
          this.session,
          this.owner,
          action.type === "fail-turn"
            ? { status: "failed", error: action.error }
            : { status: "cancelled", reason: action.reason },
        );

        return { type: "progressed", action };
      }
      case "invoke-title-model": {
        const transport = this.host.titleModel!;
        const change = new RuntimeContextChangeExecution(
          this.session.forTurnAttempt(this.owner.turnId, this.owner.attemptEpoch),
          action.changeId,
          action.turnId,
          { kind: "conversation-title" },
        );
        try {
          const result = await change.runModel({ ...transport, completesChange: true });
          if (result.title) {
            try {
              transport.publish(result.title);
            } catch {
              // Title publication is a best-effort UI notification after the durable settlement.
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          if ((await this.session.load()).view.contextChanges[action.changeId]?.outcome !== "failed") throw error;
        }
        return { type: "progressed", action };
      }
      case "complete-turn":
        return {
          type: (await this.completeTurn(action, scope.view)).type === "replayed" ? "recheck" : "progressed",
          action,
        };
    }
  }

  async run(signal?: AbortSignal): Promise<TurnProgramOutcome> {
    for (;;) {
      const step = await this.next(signal);
      if (step.type === "recheck") continue;
      if (step.action.type === "cancel-turn") return { status: "cancelled" };
      if (step.action.type === "fail-turn") return { status: "failed", error: step.action.error };
      if (step.action.type === "complete-turn") return { status: "completed" };
      if (step.type === "waiting") return { status: "waiting" };
    }
  }

  private async applySteering(
    action: Extract<SessionAction, { readonly type: "apply-steering" }>,
    view: Readonly<SessionView>,
  ): Promise<void> {
    const { execution } = await this.host.bindExecution(action.turnId, view);
    await execution.steerTurn(action);
  }

  private async invokeModel(
    action: Extract<SessionAction, { readonly type: "invoke-model" | "continue-model" | "resume-model" }>,
    scope: SessionProgramScope,
  ): Promise<void> {
    const [{ execution }, run] = await Promise.all([
      this.host.bindExecution(action.turnId, scope.view),
      this.host.modelTransport(action, scope),
    ]);
    const modelRunId = action.type === "resume-model" ? action.modelRunId : execution.modelRunId(action.stepNumber);
    const messages = await prepareSessionModelContext(
      this.session.forTurnAttempt(this.owner.turnId, this.owner.attemptEpoch),
      scope.view,
      modelRunId,
      run,
      scope.signal,
    );
    if (action.type === "resume-model") {
      await execution.resumeModelRun({
        modelRunId: action.modelRunId,
        attempt: action.attempt,
        modelId: run.modelId,
        error: { code: "MODEL_RUN_INTERRUPTED", message: "The previous provider attempt did not settle." },
      });
    } else {
      await execution.beginModelRun({
        stepNumber: action.stepNumber,
        continuation: action.type === "continue-model" ? action.continuation : undefined,
        settingsRevision: run.settingsRevision,
        modelId: run.modelId,
      });
    }
    await run.claim(modelRunId);
    const continuation =
      action.type === "continue-model" || scope.view.modelRuns[modelRunId]?.continuation !== undefined;
    if (continuation) messages.push({ role: "user", content: LENGTH_CONTINUATION_PROMPT });
    const result = await sampleWithSteering(this.session, scope, action.turnId, (signal, onOutput) =>
      run.invoke(messages, signal, onOutput),
    );
    await execution.recordModelRun(
      result ?? {
        stepNumber: action.type === "resume-model" ? scope.view.modelRuns[modelRunId]!.ordinal! : action.stepNumber,
        outcome: "interrupted",
        finishReason: "steered",
      },
    );
  }

  private async executeCalls(
    action: Extract<SessionAction, { readonly type: "execute-calls" }>,
    scope: SessionProgramScope,
  ): Promise<"progressed" | "waiting"> {
    const plans = await Promise.all(action.callIds.map((callId) => this.host.planCall(callId, scope)));
    const approvals: SessionCallPlan[] = [];
    const ready: Array<{ execution: SessionExecution; plan: SessionCallPlan; input: RuntimeCallExecutionInput }> = [];
    const prepare = async (plan: SessionCallPlan) => {
      const { execution } = await this.host.bindExecution(action.turnId, scope.view, plan.execution.callId);
      const input = executionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({ ...input, decision: plan.decision });
      return { execution, plan, input };
    };
    for (const plan of plans) {
      if (plan.decision.type === "approval" && !scope.view.interactions[plan.decision.interactionId]) {
        approvals.push(plan);
        continue;
      }
      const prepared = await prepare(plan);
      const current = await this.session.load();
      if (current.view.attempts[prepared.input.attemptId!]?.status === "running") ready.push(prepared);
    }
    const execute = async ({ execution, plan, input }: (typeof ready)[number]) => {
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
      const result = await plan.execute(permit, scope.signal);
      await execution.settleCallExecution({ ...result, attemptId: input.attemptId, effectId: input.effectId });
    };
    if (ready.every(({ plan }) => plan.concurrency === "shared")) {
      const outcomes = await Promise.allSettled(ready.map(execute));
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    } else {
      for (const call of ready) await execute(call);
    }

    if (!approvals.length) return "progressed";
    scope.signal?.throwIfAborted();
    // A sibling can both edit the workspace and lend it to a newly spawned task.
    const { view } = await this.session.load();
    const release =
      this.host.releaseWorkspaceForApproval && !Object.values(view.tasks).some((task) => task.status === "running");
    if (release) await this.host.releaseWorkspaceForApproval!();
    for (const approval of approvals) await prepare(approval);
    // Once released, even an immediate response must execute on a fresh owner.
    return release ? "waiting" : "progressed";
  }

  private async dispatchClientCalls(
    action: Extract<SessionAction, { readonly type: "dispatch-client" }>,
    scope: SessionProgramScope,
  ): Promise<void> {
    for (const callId of action.callIds) {
      const { execution } = await this.host.bindExecution(action.turnId, scope.view, callId);
      const plan = await this.host.planCall(callId, scope);
      const input = executionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({ ...input, decision: { type: "allow", policy: "kernel-client-dispatch" } });
      await execution.claimCallEffect({ ...input, effectInput: plan.effectInput });
    }
  }

  private async reconcileEffect(
    action: Extract<SessionAction, { readonly type: "reconcile-effect" }>,
    scope: SessionProgramScope,
  ): Promise<void> {
    const effect = scope.view.effects[action.effectId];
    if (effect === undefined || effect.status !== "claimed") {
      throw new Error(`Effect ${action.effectId} is not awaiting reconciliation`);
    }
    const { execution } = await this.host.bindExecution(action.turnId, scope.view);
    const settlement = await this.host.reconcileEffect(effect, scope);
    await execution.settleCallExecution({ ...settlement, attemptId: effect.attemptId, effectId: effect.effectId });
  }

  private async completeTurn(
    action: Extract<SessionAction, { readonly type: "complete-turn" }>,
    view: Readonly<SessionView>,
  ) {
    const reply = Object.values(view.contentParts)
      .filter((part) => {
        if (part.turnId === action.turnId) return true;
        if (part.modelRunId === undefined) return false;
        const owner = view.modelRuns[part.modelRunId]?.owner;
        return owner !== undefined && "turnId" in owner && owner.turnId === action.turnId;
      })
      .filter((part) => part.phase === "reply")
      .sort((left, right) => (left.ordinal ?? left.introducedAt) - (right.ordinal ?? right.introducedAt))
      .map(({ partId }) => partId);
    return settleOwnedTurn(this.session, this.owner, { status: "completed", position: view.position, reply });
  }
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

export type { RuntimeCallExecutionSettlement, EffectRow };
