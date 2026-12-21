import type { SkillListing } from "@repo/agent-plugins";
import {
  escapeXmlText,
  xmlSection,
  INSTRUCTION_SECTION_TAGS as tags,
  prepareTurnInstructions,
  resolveAgentInstructionRole,
  type ExecutionEnvironment,
  type MemoryContext,
  type InstructionRecoveryBoundary,
  type SessionView,
} from "@repo/runtime-core";

import { COMMUNICATION_POLICY } from "./communication-policy.js";
import { AGENT_IDENTITY } from "./identity.js";
import { renderMultiAgentRole } from "./role.js";
import { WORK_POLICY } from "./work-policy.js";

function renderSkills(skills: readonly SkillListing[]): string | null {
  if (!skills.length) return null;
  const body = [
    "Skills available for on-demand loading. Load relevant skills one at a time and combine their guidance when the task spans multiple capabilities.",
    ...skills.map((skill) => `- ${escapeXmlText(skill.name)}: ${escapeXmlText(skill.description)}`),
  ].join("\n");
  return xmlSection(tags.availableSkills, body);
}

/** Shared policy for both product hosts. The runtime owns framing, safety and recovery. */
export function prepareProductInstructions(
  input: {
    view: Pick<SessionView, "deliveries">;
    environment: ExecutionEnvironment;
    extensionInstructions?: readonly string[];
    skills: readonly SkillListing[];
    activatedSkill?: { name: string; body: string } | null;
    memory: MemoryContext | null;
  },
  startedAt: string,
  boundary?: InstructionRecoveryBoundary,
) {
  const { activatedSkill } = input;
  return prepareTurnInstructions(
    {
      environment: input.environment,
      memory: input.memory,
      policy: [
        xmlSection(tags.identity, AGENT_IDENTITY),
        xmlSection(tags.workPolicy, WORK_POLICY),
        xmlSection(tags.communicationPolicy, COMMUNICATION_POLICY),
        xmlSection(tags.multiAgentRole, renderMultiAgentRole(resolveAgentInstructionRole(input.view))),
      ].join("\n\n"),
      context: [
        ...(input.extensionInstructions ?? []),
        renderSkills(input.skills),
        activatedSkill
          ? xmlSection(tags.activatedSkill, escapeXmlText(activatedSkill.body), { name: activatedSkill.name })
          : null,
      ],
    },
    startedAt,
    boundary,
  );
}
