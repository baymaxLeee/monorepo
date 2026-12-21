import type { MemoryContext } from "../../memory/provider.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { renderExecutionEnvironment, type ExecutionEnvironment } from "../environment.js";
import { AUTHORITY_POLICY } from "./authority-policy.js";
import { COMMUNICATION_POLICY } from "./communication-policy.js";
import { renderMemory } from "./context-data.js";
import { AGENT_IDENTITY } from "./identity.js";
import { renderMultiAgentRole, resolveAgentInstructionRole } from "./multi-agent.js";
import { INSTRUCTION_SECTION_TAGS } from "./section-tags.js";
import type { ActivatedSkillInstruction, SkillListing, TurnInstructionSnapshot } from "./types.js";
import { WORK_POLICY } from "./work-policy.js";
import { escapeXmlText, xmlSection } from "./xml.js";

export interface InstructionRecoveryBoundary {
  readonly snapshot: { readonly execution: { readonly instructions: TurnInstructionSnapshot | null } };
  readonly instructionDigest: string;
}

interface TurnInstructionInput {
  readonly view: Pick<SessionView, "deliveries">;
  readonly extensionInstructions?: readonly string[];
  readonly memory: MemoryContext | null;
  readonly skills: readonly SkillListing[];
  readonly activatedSkill?: ActivatedSkillInstruction | null;
  readonly environment: ExecutionEnvironment;
}

interface TurnInstructions {
  readonly snapshot: TurnInstructionSnapshot;
  readonly text: string;
  withEnvironment(environment: ExecutionEnvironment): TurnInstructions;
}

function renderSkills(skills: readonly SkillListing[]): string | null {
  if (!skills.length) return null;
  const body = [
    "Skills available for on-demand loading. Follow the load_skill tool contract when one clearly matches the current request.",
    ...skills.map((skill) => `- ${escapeXmlText(skill.name)}: ${escapeXmlText(skill.description)}`),
  ].join("\n");
  return xmlSection(INSTRUCTION_SECTION_TAGS.availableSkills, body);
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
      "Your training data may be stale. Verify time-sensitive facts with the available research tools and treat this date as authoritative.",
    ].join("\n"),
  )!;
}

function snapshotInstructions(view: TurnInstructionInput["view"], startedAt: string): TurnInstructionSnapshot {
  return {
    policy: [
      xmlSection(INSTRUCTION_SECTION_TAGS.identity, AGENT_IDENTITY),
      xmlSection(INSTRUCTION_SECTION_TAGS.workPolicy, WORK_POLICY),
      xmlSection(INSTRUCTION_SECTION_TAGS.communicationPolicy, COMMUNICATION_POLICY),
      xmlSection(INSTRUCTION_SECTION_TAGS.authorityPolicy, AUTHORITY_POLICY),
      xmlSection(INSTRUCTION_SECTION_TAGS.multiAgentRole, renderMultiAgentRole(resolveAgentInstructionRole(view))),
    ].join("\n\n"),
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
  const snapshot = boundary ? boundary.snapshot.execution.instructions : snapshotInstructions(input.view, startedAt);
  if (!snapshot) throw new Error("Turn recovery instructions are missing from the durable boundary");
  const { activatedSkill } = input;
  const prefix = [
    "<agent_instructions>",
    snapshot.policy,
    ...(input.extensionInstructions ?? []),
    renderSkills(input.skills),
    activatedSkill
      ? xmlSection(INSTRUCTION_SECTION_TAGS.activatedSkill, escapeXmlText(activatedSkill.body), {
          name: activatedSkill.name,
        })
      : null,
    renderMemory(input.memory),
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
