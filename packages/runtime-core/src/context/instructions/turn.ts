import { renderMemory } from "../../memory/context.js";
import type { MemoryContext } from "../../memory/provider.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { renderExecutionEnvironment, type ExecutionEnvironment } from "../environment.js";
import { AUTHORITY_POLICY } from "./authority-policy.js";
import { INSTRUCTION_SECTION_TAGS } from "./section-tags.js";
import type { TurnInstructionSnapshot } from "./types.js";
import { xmlSection } from "./xml.js";

export interface InstructionRecoveryBoundary {
  readonly snapshot: { readonly execution: { readonly instructions: TurnInstructionSnapshot | null } };
  readonly instructionDigest: string;
}

interface TurnInstructionInput {
  readonly memory?: MemoryContext | null;
  /** Trusted product policy is frozen once. Rebuild contributed context from authorized sources on recovery. */
  readonly policy?: string;
  readonly context?: readonly (string | null)[];
  readonly environment: ExecutionEnvironment;
}

interface TurnInstructions {
  readonly snapshot: TurnInstructionSnapshot;
  readonly text: string;
  withEnvironment(environment: ExecutionEnvironment): TurnInstructions;
}

function renderTemporalEnvironment(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  return xmlSection(
    INSTRUCTION_SECTION_TAGS.environment,
    [
      `Today's date is ${year}-${month}-${day} (${weekday}).`,
      "Your training data may be stale. Verify time-sensitive facts with available sources and treat this date as authoritative.",
    ].join("\n"),
  )!;
}

function snapshotInstructions(policy: string | undefined, startedAt: string): TurnInstructionSnapshot {
  return {
    policy: [policy, xmlSection(INSTRUCTION_SECTION_TAGS.authorityPolicy, AUTHORITY_POLICY)]
      .filter(Boolean)
      .join("\n\n"),
    temporalEnvironment: renderTemporalEnvironment(new Date(startedAt)),
  };
}

/** Only the environment varies between settings revisions in a live Turn.
 * Recovery rebuilds the prefix from the frozen policy and freshly resolved host data. */
export function prepareTurnInstructions(
  input: TurnInstructionInput,
  startedAt: string,
  boundary?: InstructionRecoveryBoundary,
): TurnInstructions {
  const snapshot = boundary ? boundary.snapshot.execution.instructions : snapshotInstructions(input.policy, startedAt);
  if (!snapshot) throw new Error("Turn recovery instructions are missing from the durable boundary");
  const prefix = [
    "<agent_instructions>",
    snapshot.policy,
    ...(input.context ?? []),
    renderMemory(input.memory ?? null),
    snapshot.temporalEnvironment,
  ]
    .filter((section) => section !== null)
    .join("\n\n");
  const withEnvironment = (environment: ExecutionEnvironment): TurnInstructions => ({
    snapshot,
    text: [prefix, renderExecutionEnvironment(environment), "</agent_instructions>"].join("\n\n"),
    withEnvironment,
  });
  const instructions = withEnvironment(input.environment);
  if (boundary && canonicalDigest(instructions.text) !== boundary.instructionDigest) {
    throw new Error("Turn recovery instructions do not match the durable boundary");
  }
  return instructions;
}
