import { CodexContextEngine } from "../../context/engine/context-engine.js";
import { isContextWindowExceeded } from "../../context/overflow.js";
import type { RuntimeTurnAttemptOwnership } from "../../execution/journal.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { RuntimeContextChangeExecution } from "../context-execution.js";
import { SessionExecution } from "../execution.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { LENGTH_CONTINUATION_PROMPT, decideSessionAction, type SessionAction } from "./decision.js";
import { settleOwnedTurn } from "./finalization.js";
import { sampleWithSteering } from "./generation-steering.js";
import type { SessionHostPorts, SessionProgramScope } from "./ports.js";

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
class SessionProgram {
  private readonly contextEngine = new CodexContextEngine();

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
        const execution = await this.bindExecution(action.turnId, scope.view);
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
        const execution = await this.bindExecution(action.turnId, scope.view);
        await execution.settleCallExecution({
          callId: action.callId,
          attemptId: action.attemptId,
          outcome: "interrupted",
          error: { code: "ATTEMPT_INTERRUPTED", message: "Execution stopped before its effect was claimed." },
        });
        return { type: "progressed", action };
      }
      case "reconcile-effect":
        return { type: (await this.reconcileEffect(action, scope)) === "running" ? "waiting" : "progressed", action };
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
    const execution = await this.bindExecution(action.turnId, view);
    await execution.steerTurn(action);
  }

  private async invokeModel(
    action: Extract<SessionAction, { readonly type: "invoke-model" | "continue-model" | "resume-model" }>,
    scope: SessionProgramScope,
  ): Promise<void> {
    const [execution, run] = await Promise.all([
      this.bindExecution(action.turnId, scope.view),
      this.host.modelTransport(action, scope),
    ]);
    const modelRunId = action.type === "resume-model" ? action.modelRunId : execution.modelRunId(action.stepNumber);
    let messages = await this.contextEngine.prepare(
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
    let acceptedOutput = false;
    const sample = () =>
      sampleWithSteering(
        this.session,
        scope,
        action.turnId,
        (signal, onOutput) =>
          run.invoke(
            continuation ? [...messages, { role: "user", content: LENGTH_CONTINUATION_PROMPT }] : messages,
            signal,
            onOutput,
          ),
        () => {
          acceptedOutput = true;
        },
      );
    let result: Awaited<ReturnType<typeof sample>>;
    try {
      result = await sample();
    } catch (error) {
      if (acceptedOutput || !isContextWindowExceeded(error)) throw error;
      messages = await this.contextEngine.prepare(
        this.session.forTurnAttempt(this.owner.turnId, this.owner.attemptEpoch),
        (await this.session.load()).view,
        modelRunId,
        run,
        scope.signal,
        true,
      );
      result = await sample();
    }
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
    return this.host.executionPlane.execute(action.callIds, action.turnId, scope, this.host.executionHost, {
      bindExecution: (turnId, view, callId) => this.bindExecution(turnId, view, callId),
      loadView: async () => (await this.session.load()).view,
      workspaceAttached: this.host.workspaceAttached,
      releaseWorkspaceForApproval: this.host.releaseWorkspaceForApproval?.bind(this.host),
    });
  }

  private async dispatchClientCalls(
    action: Extract<SessionAction, { readonly type: "dispatch-client" }>,
    scope: SessionProgramScope,
  ): Promise<void> {
    // Client dispatch still uses the same frozen plan and durable Effect
    // boundary; only the physical invocation occurs in the trusted client.
    await this.host.executionPlane.dispatchClient(action.callIds, action.turnId, scope, this.host.executionHost, {
      bindExecution: (turnId, view, callId) => this.bindExecution(turnId, view, callId),
      loadView: async () => (await this.session.load()).view,
    });
  }

  private async reconcileEffect(
    action: Extract<SessionAction, { readonly type: "reconcile-effect" }>,
    scope: SessionProgramScope,
  ): Promise<"running" | "settled"> {
    const effect = scope.view.effects[action.effectId];
    if (effect === undefined || (effect.status !== "claimed" && effect.status !== "dispatched")) {
      throw new Error(`Effect ${action.effectId} is not awaiting reconciliation`);
    }
    const execution = await this.bindExecution(action.turnId, scope.view);
    return this.host.executionPlane.reconcile(effect, scope, this.host.executionHost, execution);
  }

  private async bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string) {
    const binding = await this.host.bindExecution(turnId, view, callId);
    return new SessionExecution(
      this.session.forTurnAttempt(turnId, this.owner.attemptEpoch),
      turnId,
      this.owner.attemptEpoch,
      binding.catalogRevision,
      binding.policyRevision,
      binding.sandboxProfile,
      binding.workspaceGeneration,
      binding.authorizationMode,
      binding.environment,
    );
  }

  private async completeTurn(
    action: Extract<SessionAction, { readonly type: "complete-turn" }>,
    view: Readonly<SessionView>,
  ) {
    const reply = view.turns[action.turnId]!.reply ?? [];
    return settleOwnedTurn(this.session, this.owner, { status: "completed", position: view.position, reply });
  }
}

export function createSessionProgram(
  session: StoredRuntimeSession,
  owner: RuntimeTurnAttemptOwnership,
  host: SessionHostPorts,
): SessionProgram {
  return new SessionProgram(session, owner, host);
}

export type SessionProgramHandle = SessionProgram;
