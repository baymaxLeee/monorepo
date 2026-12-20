import type { SessionProgramStep } from "../../harness/agent-loop.js";
import { GenerationTask } from "../../harness/generation.js";
import { withdrawStaleApprovals } from "../../harness/hitl/approvals.js";
import { HostTransitions } from "../../harness/session-machine/host-transitions.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { SessionAction } from "../core/kernel-host.js";
import { settleOwnedTurn } from "./finalization.js";
import type { StoredRuntimeSession } from "./session.js";
import type { SessionHostPorts, SessionProgramScope } from "./turn-step-types.js";

/** Dispatch exactly one kernel decision. All effects, including client
 * dispatch, cross the same authority and journal boundaries. */
export class TurnStep {
  private readonly generation: GenerationTask;
  constructor(
    private readonly session: StoredRuntimeSession,
    private readonly owner: RuntimeTurnAttemptOwnership,
    private readonly host: SessionHostPorts,
  ) {
    this.generation = new GenerationTask(session, owner, host);
  }

  async run(scope: SessionProgramScope): Promise<SessionProgramStep> {
    const { action, signal } = scope;
    switch (action.type) {
      case "wait-interaction":
      case "wait-tasks": {
        if (action.type === "wait-interaction" && (await this.withdrawLateApprovals(scope, action)))
          return { type: "recheck", action };
        if (this.host.workspaceAttached || action.type === "wait-tasks") {
          await this.waitWithAttachedEnvironment(scope);
          return { type: "recheck", action };
        }
        return { type: (await this.host.park(scope.view.position)) ? "waiting" : "recheck", action };
      }
      case "receive-task-messages":
      case "apply-steering": {
        const execution = await this.bindExecution(action.turnId, scope.view);
        const result = await execution.applyTurnInput(scope.view.position, action);
        return { type: result.type === "replayed" ? "recheck" : "progressed", action };
      }
      case "invoke-model":
      case "continue-model":
      case "resume-model":
        return {
          type: await this.generation.request(action, scope, () => this.bindExecution(action.turnId, scope.view)),
          action,
        };
      case "execute-calls":
        return { type: await this.executeCalls(action, scope), action };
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
      case "cancel-turn":
      case "complete-turn": {
        signal?.throwIfAborted();
        await this.host.executionPlane.stopProcesses();
        signal?.throwIfAborted();
        const result = await settleOwnedTurn(
          this.session,
          this.owner,
          action.type === "complete-turn"
            ? {
                status: "completed",
                position: scope.view.position,
                reply: scope.view.turns[action.turnId]!.reply ?? [],
              }
            : action.type === "fail-turn"
              ? { status: "failed", error: action.error }
              : { status: "cancelled", reason: action.reason },
        );
        return { type: result.type === "replayed" ? "recheck" : "progressed", action };
      }
    }
  }

  // A step can still be sampling or finishing peer tools when the mode changes.
  // In that order the settings transaction could not yet see these approvals.
  private async withdrawLateApprovals(
    { view, currentSettingsRevision }: SessionProgramScope,
    action: Extract<SessionAction, { type: "wait-interaction" }>,
  ) {
    const plan = action.interactionIds
      .map((id) => view.interactions[id]?.approvalPlan)
      .find(
        (plan) => plan?.modelRunId && view.modelRuns[plan.modelRunId]?.settingsRevision !== currentSettingsRevision,
      );
    if (!plan) return false;
    const { authorizationMode } = await this.host.bindExecution(action.turnId, view, plan.callId);
    const change = withdrawStaleApprovals(view, authorizationMode);
    if (!change) return false;
    const commitId = `late-approval:${view.position}`;
    await this.session
      .forTurnAttempt(action.turnId, this.owner.attemptEpoch)
      .transition({ at: new Date().toISOString(), commitId }, (current) =>
        current.position === view.position ? change : { replayOf: commitId },
      );
    return true;
  }

  private async waitWithAttachedEnvironment(scope: SessionProgramScope): Promise<void> {
    if ((await this.session.load()).position !== scope.view.position) return;
    await this.host.persistAttachedBoundary(scope);
    if ((await this.session.load()).position !== scope.view.position) return;
    this.host.attachedWaitStarted?.();
    await this.host.waitAfter(scope.view.position, scope.signal);
    scope.signal?.throwIfAborted();
  }

  private async executeCalls(
    action: Extract<SessionAction, { readonly type: "execute-calls" }>,
    scope: SessionProgramScope,
  ): Promise<"progressed" | "waiting"> {
    return this.host.executionPlane.execute(action.callIds, action.turnId, scope, this.host.executionHost, {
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
    return new HostTransitions(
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
}
