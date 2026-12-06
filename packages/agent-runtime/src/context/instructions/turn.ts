import { canonicalDigest } from "../../protocol/canonical.js";
import historical from "./digest-only-policies.json" with { type: "json" };
import type { AgentInstructionRole } from "./multi-agent.js";
import {
  buildInstructionPlan,
  renderTemporalEnvironment,
  type InstructionPlanInput,
  type TurnInstructionSnapshot,
} from "./plan.js";

export interface InstructionRecoveryBoundary {
  readonly snapshot: { readonly execution: { readonly instructions: TurnInstructionSnapshot | null } };
  readonly instructionDigest: string;
  readonly provisional?: true;
}

/** The first complete boundary freezes product policy. Provider, skill, memory and
 * execution-environment inputs always come from the host's authenticated sources. */
export function prepareTurnInstructions(
  input: InstructionPlanInput,
  startedAt: string,
  boundary?: InstructionRecoveryBoundary,
) {
  const start = new Date(startedAt);
  const plan = buildInstructionPlan({ ...input, input: { ...input.input, now: start } });
  if (!boundary || boundary.provisional) {
    return { text: plan.render(), snapshot: plan.snapshot() };
  }
  const stored = boundary.snapshot.execution.instructions;
  if (stored !== null) {
    const text = plan.render(stored);
    if (canonicalDigest(text) === boundary.instructionDigest) return { text, snapshot: stored };
  } else {
    // Only complete boundaries written before policy snapshots need reconstruction.
    // Keep the original generation, including the calendar day of its physical owner.
    const policies = digestOnlyPolicies(input.input.agentRole ?? "root");
    const day = new Date(Math.max(Date.now(), start.getTime()));
    // The producing host may have been in a different timezone.
    day.setDate(day.getDate() + 1);
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    for (; day >= start; day.setDate(day.getDate() - 1)) {
      const temporalEnvironment = renderTemporalEnvironment(day);
      for (const policy of policies) {
        const snapshot = { policy, temporalEnvironment };
        const text = plan.render(snapshot);
        if (canonicalDigest(text) === boundary.instructionDigest) return { text, snapshot };
      }
    }
  }
  throw new Error("Turn recovery instructions do not match the durable boundary");
}

function digestOnlyPolicies(role: AgentInstructionRole): string[] {
  return [[...historical.common, "", ...historical[role]].join("\n"), historical.core.join("\n")];
}
