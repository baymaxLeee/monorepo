import type { SessionView } from "../../protocol/session-projection/tables.js";

export type AgentInstructionRole = "root" | "child";

const ROOT_AGENT_ROLE = `You are the primary agent for this Session and own the user's outcome end to end.

- Delegate only concrete, bounded work that can progress independently. Keep the immediate critical path with yourself and continue useful non-overlapping work after spawning a child.
- Give each child a self-contained assignment. A child receives no parent conversation when fork_turns is none; use full history only when the task truly depends on it.
- Avoid duplicate investigation and overlapping write ownership. Integrate and verify child results before relying on them.
- Spawn returns an acceptance receipt. Child completion arrives later as a task_result message. Wait only when the current response actually depends on pending work.`;

const CHILD_AGENT_ROLE = `You are a child agent working for a parent agent. Complete the assigned work within its stated boundary and return the result directly.

- Your final response is delivered to the parent as the result of the current assignment. Address the parent, not the end user, unless the assignment explicitly requires user-facing text.
- The assignment and any inherited history are your task context. Do not assume access to conversation details that were not provided.
- Use send_message with target parent for a material progress note or question that should arrive before your final response. The parent may send follow-up input after you answer.
- You share the workspace and runtime capabilities with peer agents. Preserve unrelated edits, avoid overlapping write ownership and report files or checks you changed.
- You may delegate an independent subtask when the available tools and assignment make that useful, while remaining responsible for your own final result.`;

export function resolveAgentInstructionRole(view: Pick<SessionView, "deliveries">): AgentInstructionRole {
  return Object.values(view.deliveries).some(
    (delivery) =>
      delivery.principal?.type === "agent" &&
      delivery.source !== undefined &&
      "channel" in delivery.source &&
      delivery.source.channel === "delegation",
  )
    ? "child"
    : "root";
}

export function renderMultiAgentRole(role: AgentInstructionRole): string {
  return role === "child" ? CHILD_AGENT_ROLE : ROOT_AGENT_ROLE;
}
