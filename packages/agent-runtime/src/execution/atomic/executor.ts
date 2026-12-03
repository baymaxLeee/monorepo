import type { ModelMessage } from "ai";

import { frozenSnapshot } from "../../protocol/canonical.js";
import { callTurn } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { acceptedCallApproval } from "../../session/machine/clearance.js";
import { activePermissionGrants } from "../../session/machine/permissions.js";
import { ExecutionEffects } from "../effects/invoke.js";
import type { SessionServices } from "../process/session-services.js";
import type { ApprovalReviewer } from "./approval-reviewer.js";
import { sandboxRetryForCall } from "./escalation.js";
import { planToolCall } from "./plan.js";
import type { AuthorizationMode } from "./policy/authorization-mode.js";
import { ToolPolicy, type ToolPolicySettings } from "./policy/tool-policy.js";

/** The shared Call planner. The Session machine records each decision before effects can run. */
export class AtomicToolExecutor {
  readonly effects: ExecutionEffects;
  private policy: ToolPolicy;
  constructor(
    private readonly settings: ToolPolicySettings & {
      sessionServices?: SessionServices;
      approvalReviewer?: ApprovalReviewer;
    },
  ) {
    this.policy = new ToolPolicy(settings, settings.authorizationMode);
    this.effects = new ExecutionEffects(
      settings.sessionServices,
      () => this.policy.profile,
      settings.fileSystemPolicy?.workingDirectory,
    );
  }
  get networkPermissionRequests() {
    return this.settings.networkPermissionRequests ?? "enabled";
  }

  async activateAuthorizationMode(mode: AuthorizationMode) {
    this.effects.assertOpen();
    if (this.policy.mode === mode) return;
    const policy = new ToolPolicy(this.settings, mode);
    await this.effects.services.stopProcesses();
    this.policy = policy;
  }

  /** Resume an accepted plan or review the journal-owned Call and its one eligible escalation. */
  async planCall(
    view: Readonly<SessionView>,
    callId: string,
    messages: readonly ModelMessage[],
    policyRevision: string,
    mode?: AuthorizationMode,
  ) {
    this.effects.assertOpen();
    const call = view.calls[callId];
    if (!call || call.status === "settled") throw new Error(`Call ${callId} cannot execute`);
    const retry = sandboxRetryForCall(view, callId);
    const operationId = retry ? `${callId}:retry:${retry.deniedAttemptId}` : callId;
    if (mode !== undefined) await this.activateAuthorizationMode(mode);
    const turnId = callTurn(view, call);
    if (!turnId) throw new Error("Call has no issuing Turn");
    this.policy = new ToolPolicy(this.settings, this.policy.mode, activePermissionGrants(view, turnId));
    const approved = acceptedCallApproval(view, callId);
    const frozen = approved?.approvalPlan;
    if (approved && frozen)
      return frozenSnapshot({
        action: frozen.action,
        authority: frozen.authority,
        input: call.input ?? {},
        sandboxDenial: frozen.sandboxDenial,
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
    const plan = await planToolCall(
      {
        callId,
        toolName: call.capability.name,
        input: call.input ?? {},
        toolMetadata: call.capability.metadata,
        messages,
        policyRevision,
        retry,
      },
      this.policy,
      this.effects.services.commands,
      this.settings.approvalReviewer,
    );
    return { ...plan, policyRevision, operationId };
  }

  close() {
    return this.effects.close();
  }
}
