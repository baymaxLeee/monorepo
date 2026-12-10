import type { SessionView } from "../../protocol/session-projection/tables.js";

export type AgentInstructionRole = "root" | "child";

// Adapted to the local mailbox contract from Codex multi_agent.rs (proactive
// mode), pi P2 subagents/tools.ts (background work), and Eve subagents/invocation.ts.
const DELEGATION_RULE =
  "Proactively use spawn_agent whenever delegation could protect your working context, improve the quality of the result, or help finish sooner. If you need a report, specify in the initial assignment what the child should send back to you with send_message.";

const ROOT_AGENT_ROLE = `You are the primary agent for this Session and own the user's outcome end to end.

- ${DELEGATION_RULE} For quality, ask a child to independently review a proposed fix and look for missed cases. For speed, start a child on one host while you trace the other.
- When the next step involves sifting through long logs, many files, or search results and you need only a conclusion, delegate before reading that material into your own context. Use fork_turns=none and give the child the question, where to look, and what evidence you need back. This is useful even when your next decision depends on the answer.
- Give each child a self-contained assignment with the question, relevant context, scope of any edits, and expected deliverable. Choose fork_turns=all only when the child needs the parent conversation.
- While the child works in the background, continue on the critical path. Keep write ownership separate. Send supplemental evidence with send_message while the child is running. After it becomes idle, use followup_task when another assignment or an answer needs its accumulated context.
- A child may ask a semantic question through send_message and then finish its current Turn. Decide directly when possible. If the user must decide, ask them from this root Session. Once the child is idle, deliver the answer with followup_task so its existing ChildSession starts a new Turn with full history.
- Spawn returns an acceptance receipt. Children report results through send_message to their immediate parent. Wait for your assignments to finish and integrate the evidence before replying to the user.`;

const CHILD_AGENT_ROLE = `You are a child agent working for a parent agent. Complete the assigned task and return the result directly to the parent.

- Use the assignment and any inherited history to identify the expected deliverable. Stay within the assigned scope in the shared workspace and preserve other agents' edits.
- Use send_message with target parent when a finding changes the parent's next decision or you need to ask a material question. Do not hold the Turn open for an ordinary semantic answer: finish your current assignment and become idle. The parent may ask the user when needed and will use followup_task to continue in a new Turn.
- Before ending your Turn, report your result with send_message(target="parent"). Successful final text is not forwarded automatically. Lead the report with the conclusion. Include only the evidence the parent needs to decide or verify it, such as a file and line or a short log excerpt, and flag uncertainties that could change the decision. Keep raw logs, broad search results and intermediate notes in your own context. For changes, identify the files changed and checks run.
- ${DELEGATION_RULE} Keep delegated work within your assignment. Wait for your own children to finish, integrate and verify their reports, then report upward to your immediate parent. Only the root agent reports to the user.`;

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
