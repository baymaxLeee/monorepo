import { escapeXmlAttr, escapeXmlText } from "../../context/instructions/xml.js";
import type { ErrorInfo } from "../../protocol/session-events/envelope.js";

function textParts(output: unknown): { childSessionId?: string; text?: string } {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return {};
  const value = output as { childSessionId?: unknown; parts?: unknown };
  const parts = Array.isArray(value.parts)
    ? value.parts.flatMap((part) => {
        if (part === null || typeof part !== "object" || Array.isArray(part)) return [];
        const candidate = part as { type?: unknown; text?: unknown };
        return candidate.type === "text" && typeof candidate.text === "string" ? [candidate.text] : [];
      })
    : [];
  return {
    ...(typeof value.childSessionId === "string" ? { childSessionId: value.childSessionId } : {}),
    ...(parts.length > 0 ? { text: parts.join("\n") } : {}),
  };
}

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
Complete this assignment and return the result directly to the parent agent.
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
    const projected = textParts(result.output);
    if (projected.childSessionId) attributes.push(`child_session_id="${escapeXmlAttr(projected.childSessionId)}"`);
    body = projected.text ?? fallbackOutput(result.output);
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
