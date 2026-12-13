import type { ExecPolicyRule } from "../exec-policy.js";
import { APPROVAL_RULE_OPTION_ID } from "../protocol/session-events/families/approval.js";
import type { SessionView } from "../protocol/session-projection/tables.js";

export interface SessionExecPolicyRule {
  readonly rule: ExecPolicyRule;
  readonly policyRevision: string;
}

export type ReadExecPolicyRules = () => Promise<readonly SessionExecPolicyRule[]>;

/** Shared exec policy reconstructed from accepted rule decisions in source journals. */
export function sessionExecPolicyRules(view: Readonly<SessionView>): SessionExecPolicyRule[] {
  return Object.values(view.responses).flatMap((response) => {
    if (response.outcome !== "applied" || response.value?.optionId !== APPROVAL_RULE_OPTION_ID) return [];
    const interaction = view.interactions[response.interactionId];
    const amendment = interaction?.request.proposedExecPolicyAmendment;
    if (
      !amendment ||
      interaction.status !== "settled" ||
      interaction.outcome !== "accepted" ||
      !interaction.cause ||
      !("responseId" in interaction.cause) ||
      interaction.cause.responseId !== response.responseId ||
      !interaction.approvalPlan ||
      interaction.approvalPlan.tool.name !== "bash" ||
      view.deliveries[response.deliveryId]?.principal?.type !== "user" ||
      !interaction.request.options?.some((option) => option.id === APPROVAL_RULE_OPTION_ID)
    )
      return [];
    return [
      {
        rule: { prefix: [...amendment.command], decision: "allow", bypassSandbox: true },
        policyRevision: interaction.approvalPlan.policyRevision,
      },
    ];
  });
}
