import {
  type SkillListing,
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
      context: input.extensionInstructions,
      skills: input.skills,
      activatedSkill: input.activatedSkill,
    },
    startedAt,
    boundary,
  );
}
