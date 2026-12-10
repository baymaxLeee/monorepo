import type { ExecPolicyRule } from "../../execution/policy/exec-policy.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";

export interface SessionExecPolicyRule {
  readonly rule: ExecPolicyRule;
  readonly policyRevision: string;
}

export type ReadExecPolicyRules = () => Promise<readonly SessionExecPolicyRule[]>;

/** Codex's shared exec policy, reconstructed from accepted rule decisions in source journals. */
export function sessionExecPolicyRules(view: Readonly<SessionView>): SessionExecPolicyRule[] {
  return Object.values(view.responses).flatMap((response) => {
    if (response.outcome !== "applied" || response.reviewDecision?.type !== "approved-execpolicy-amendment") return [];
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
      canonicalDigest(amendment) !== canonicalDigest(response.reviewDecision.amendment)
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
