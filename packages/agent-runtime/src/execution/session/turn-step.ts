import type { ExecutionPolicyDecision } from "../../harness/call-executor.js";
import type { ErrorInfo } from "../../protocol/session-events/index.js";
import type { EffectRow, SessionView } from "../../protocol/session-projection/tables.js";
import type { RuntimeSession } from "../runtime-session.js";
import {
  type RuntimeCallExecutionInput,
  type RuntimeCallExecutionSettlement,
  type RuntimeModelRunResult,
  type RuntimeSessionExecution,
} from "../session-execution.js";
import { SessionKernel, type SessionKernelAction } from "./decision.js";

export interface SessionStepScope {
  readonly action: SessionKernelAction;
  readonly signal?: AbortSignal;
  readonly view: Readonly<SessionView>;
}

export interface SessionKernelExecutionBinding {
  readonly execution: RuntimeSessionExecution;
}

export interface SessionKernelCallPlan {
  readonly execution: RuntimeCallExecutionInput;
  readonly decision: ExecutionPolicyDecision;
  readonly effectInput: unknown;
  /** Only explicitly shared plans may overlap. */
  readonly concurrency: "shared" | "exclusive";
  execute(signal?: AbortSignal): Promise<RuntimeCallExecutionSettlement>;
}

export interface SessionKernelHost {
  bindExecution(turnId: string, view: Readonly<SessionView>): Promise<SessionKernelExecutionBinding>;
  prepareModelRun(
    action: Extract<SessionKernelAction, { readonly type: "invoke-model" | "resume-model" }>,
    scope: SessionStepScope,
  ): Promise<{
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(signal?: AbortSignal): Promise<RuntimeModelRunResult>;
  }>;
  planCall(callId: string, scope: SessionStepScope): Promise<SessionKernelCallPlan>;
  reconcileEffect(effect: EffectRow, scope: SessionStepScope): Promise<RuntimeCallExecutionSettlement>;
  beforeCompleteTurn?(
    action: Extract<SessionKernelAction, { readonly type: "complete-turn" }>,
    scope: SessionStepScope,
  ): Promise<void>;
}

export type SessionKernelStepResult =
  | { readonly type: "progressed"; readonly action: SessionKernelAction }
  | { readonly type: "waiting"; readonly action: SessionKernelAction };

/**
 * Executes one durable Kernel decision. Hosts supply transports and effects;
 * every lifecycle fact is authored by this shared driver and its state machine.
 */
export class SessionKernelDriver {
  constructor(
    private readonly session: RuntimeSession,
    private readonly host: SessionKernelHost,
  ) {}

  async step(signal?: AbortSignal): Promise<SessionKernelStepResult> {
    signal?.throwIfAborted();
    const projection = await this.session.load();
    const action = SessionKernel.next(projection.view);
    const scope: SessionStepScope = { action, signal, view: projection.view };

    switch (action.type) {
      case "idle":
      case "start-turn":
      case "wait-interaction":
      case "wait-client":
      case "wait-execution":
        return { type: "waiting", action };
      case "join-turn":
        await this.joinTurn(action);
        return { type: "progressed", action };
      case "invoke-model":
      case "resume-model":
        await this.invokeModel(action, scope);
        return { type: "progressed", action };
      case "execute-calls":
        await this.executeCalls(action, scope);
        return { type: "progressed", action };
      case "dispatch-client":
        await this.dispatchClientCalls(action, scope);
        return { type: "progressed", action };
      case "reconcile-effect":
        await this.reconcileEffect(action, scope);
        return { type: "progressed", action };
      case "complete-turn":
        await this.host.beforeCompleteTurn?.(action, scope);
        await this.completeTurn(action, projection.view);
        return { type: "progressed", action };
    }
  }

  async run(signal?: AbortSignal): Promise<{ readonly type: "waiting"; readonly action: SessionKernelAction }> {
    for (;;) {
      const result = await this.step(signal);
      if (result.type === "waiting") return result;
      // A physical Host attempt owns exactly one logical Turn. A queued
      // next-turn Delivery must be claimed by a new fenced Host attempt.
      if (result.action.type === "complete-turn") return { type: "waiting", action: result.action };
    }
  }

  /** Terminalize the active logical Turn through the shared state machine. */
  async fail(turnId: string, error: ErrorInfo): Promise<void> {
    const { view } = await this.session.load();
    if (view.turns[turnId]?.status === "settled") return;
    const { execution } = await this.host.bindExecution(turnId, view);
    await execution.failTurn(error);
  }

  /** Cancellation is a semantic Kernel command; hosts only abort transports. */
  async cancel(turnId: string, reason: string): Promise<void> {
    const { view } = await this.session.load();
    if (view.turns[turnId]?.status === "settled") return;
    const { execution } = await this.host.bindExecution(turnId, view);
    await execution.cancelTurn(reason);
  }

  private async invokeModel(
    action: Extract<SessionKernelAction, { readonly type: "invoke-model" | "resume-model" }>,
    scope: SessionStepScope,
  ): Promise<void> {
    const [{ execution }, run] = await Promise.all([
      this.host.bindExecution(action.turnId, scope.view),
      this.host.prepareModelRun(action, scope),
    ]);
    const modelRunId = action.type === "invoke-model" ? execution.modelRunId(action.stepNumber) : action.modelRunId;
    if (action.type === "invoke-model") {
      await execution.beginModelRun({
        stepNumber: action.stepNumber,
        settingsRevision: run.settingsRevision,
        modelId: run.modelId,
      });
    } else {
      await execution.resumeModelRun({
        modelRunId: action.modelRunId,
        attempt: action.attempt,
        modelId: run.modelId,
        error: { code: "MODEL_RUN_INTERRUPTED", message: "The previous provider attempt did not settle." },
      });
    }
    await run.claim(modelRunId);
    const result = await run.invoke(scope.signal);
    await execution.recordModelRun(result);
  }

  private async joinTurn(action: Extract<SessionKernelAction, { readonly type: "join-turn" }>): Promise<void> {
    const { view } = await this.session.load();
    const { execution } = await this.host.bindExecution(action.turnId, view);
    await execution.joinTurn(action.deliveryIds);
  }

  private async executeCalls(
    action: Extract<SessionKernelAction, { readonly type: "execute-calls" }>,
    scope: SessionStepScope,
  ): Promise<void> {
    const { execution } = await this.host.bindExecution(action.turnId, scope.view);
    const plans = await Promise.all(action.callIds.map((callId) => this.host.planCall(callId, scope)));
    const ready: Array<{ readonly plan: SessionKernelCallPlan; readonly input: RuntimeCallExecutionInput }> = [];
    for (const plan of plans) {
      const input = kernelExecutionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({ ...input, decision: plan.decision });
      if (plan.decision.type !== "allow") continue;
      const claim = await execution.claimCallEffect({
        ...input,
        effectInput: plan.effectInput,
      });
      if (claim.type === "replay") {
        await execution.settleCallExecution({
          attemptId: input.attemptId,
          callId: input.callId,
          effectId: input.effectId,
          outcome: claim.outcome,
          output: claim.result,
          error: claim.error,
        });
      } else if (claim.type === "claimed") {
        ready.push({ plan, input });
      }
    }
    const parallel = ready.every(({ plan }) => plan.concurrency === "shared");
    const results = parallel
      ? await Promise.all(ready.map(({ plan }) => plan.execute(scope.signal)))
      : await sequentially(ready, scope.signal);
    for (const [index, result] of results.entries()) {
      const input = ready[index]!.input;
      await execution.settleCallExecution({ ...result, attemptId: input.attemptId, effectId: input.effectId });
    }
  }

  private async dispatchClientCalls(
    action: Extract<SessionKernelAction, { readonly type: "dispatch-client" }>,
    scope: SessionStepScope,
  ): Promise<void> {
    const { execution } = await this.host.bindExecution(action.turnId, scope.view);
    for (const callId of action.callIds) {
      const plan = await this.host.planCall(callId, scope);
      const input = kernelExecutionInput(execution, scope.view, plan.execution);
      await execution.planCallExecution({
        ...input,
        decision: { type: "allow", policy: "kernel-client-dispatch" },
      });
      await execution.claimCallEffect({ ...input, effectInput: plan.effectInput });
    }
  }

  private async reconcileEffect(
    action: Extract<SessionKernelAction, { readonly type: "reconcile-effect" }>,
    scope: SessionStepScope,
  ): Promise<void> {
    const effect = scope.view.effects[action.effectId];
    if (effect === undefined || effect.status !== "claimed") {
      throw new Error(`Effect ${action.effectId} is not awaiting reconciliation`);
    }
    const { execution } = await this.host.bindExecution(action.turnId, scope.view);
    const settlement = await this.host.reconcileEffect(effect, scope);
    await execution.settleCallExecution({
      ...settlement,
      attemptId: effect.attemptId,
      effectId: effect.effectId,
    });
  }

  private async completeTurn(
    action: Extract<SessionKernelAction, { readonly type: "complete-turn" }>,
    view: Readonly<SessionView>,
  ): Promise<void> {
    const reply = Object.values(view.contentParts)
      .filter((part) => {
        if (part.turnId === action.turnId) return true;
        if (part.modelRunId === undefined) return false;
        const owner = view.modelRuns[part.modelRunId]?.owner;
        return owner !== undefined && "turnId" in owner && owner.turnId === action.turnId;
      })
      .filter((part) => part.phase === "reply")
      .sort((a, b) => (a.ordinal ?? a.introducedAt) - (b.ordinal ?? b.introducedAt))
      .map(({ partId }) => partId);
    const { execution } = await this.host.bindExecution(action.turnId, view);
    await execution.completeTurn(reply);
  }
}

async function sequentially(
  plans: readonly { readonly plan: SessionKernelCallPlan; readonly input: RuntimeCallExecutionInput }[],
  signal?: AbortSignal,
): Promise<RuntimeCallExecutionSettlement[]> {
  const results: RuntimeCallExecutionSettlement[] = [];
  for (const { plan } of plans) {
    signal?.throwIfAborted();
    results.push(await plan.execute(signal));
  }
  return results;
}

function kernelExecutionInput(
  execution: RuntimeSessionExecution,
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
