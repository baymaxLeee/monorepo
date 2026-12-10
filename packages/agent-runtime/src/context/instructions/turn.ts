import { canonicalDigest } from "../../protocol/canonical.js";
import { buildInstructionPlan, type InstructionPlanInput, type TurnInstructionSnapshot } from "./plan.js";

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
  }
  throw new Error("Turn recovery instructions do not match the durable boundary");
}
