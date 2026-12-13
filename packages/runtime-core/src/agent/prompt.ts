import { escapeXmlAttr, escapeXmlText } from "../context/instructions/xml.js";
import type { ErrorInfo } from "../protocol/session-events/envelope.js";

function fallbackOutput(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output ?? null);
  } catch {
    return String(output);
  }
}

export function renderAgentAssignment(input: {
  taskId: string;
  taskName: string;
  parentSessionId: string;
  message: string;
}): string {
  return `<agent_assignment task_id="${escapeXmlAttr(input.taskId)}" task_name="${escapeXmlAttr(input.taskName)}" parent_session_id="${escapeXmlAttr(input.parentSessionId)}">
Complete this assignment and report the result with send_message(target="parent") before ending your Turn.
<task>${escapeXmlText(input.message)}</task>
</agent_assignment>`;
}

export function renderAgentMessage(input: {
  taskId: string;
  taskName: string;
  sender: "parent" | "child";
  message: string;
}): string {
  return `<agent_message task_id="${escapeXmlAttr(input.taskId)}" task_name="${escapeXmlAttr(input.taskName)}" sender="${input.sender}">
${escapeXmlText(input.message)}
</agent_message>`;
}

export function renderAgentTaskResult(
  task: { taskId: string; name: string },
  result:
    | { outcome: "completed"; output?: unknown }
    | { outcome: "failed"; error: ErrorInfo }
    | { outcome: "cancelled"; reason?: string },
): string {
  const attributes = [
    `task_id="${escapeXmlAttr(task.taskId)}"`,
    `task_name="${escapeXmlAttr(task.name)}"`,
    `status="${result.outcome}"`,
  ];
  let body: string;
  if (result.outcome === "completed") {
    body = fallbackOutput(result.output);
  } else if (result.outcome === "failed") {
    attributes.push(`error_code="${escapeXmlAttr(result.error.code)}"`);
    body = result.error.message;
  } else {
    body = result.reason ?? "cancelled";
  }
  return `<task_result ${attributes.join(" ")}>
${escapeXmlText(body)}
</task_result>`;
}

export function queuedMessageOutput(taskId: string) {
  return { type: "text" as const, value: `Queued message for task ${taskId}.` };
}
