import { isDelegationAssignment } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";

export type AgentInstructionRole = "root" | "child";

export function resolveAgentInstructionRole(view: Pick<SessionView, "deliveries">): AgentInstructionRole {
  return Object.values(view.deliveries).some(isDelegationAssignment) ? "child" : "root";
}
