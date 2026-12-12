import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";

export function withResult(messages: readonly ModelMessage[], result: ToolResultPart): ModelMessage[] {
  const next = [...messages];
  const asking = findCall(next, result.toolCallId);
  if (asking === undefined) {
    next.push({ content: [result], role: "tool" });
    return next;
  }
  const part = { ...result, toolName: asking.call.toolName };
  let end = asking.index + 1;
  while (next[end]?.role === "assistant") end += 1;
  const following = next[end];
  if (following?.role === "tool") {
    next[end] = { ...following, content: [...following.content, part] };
  } else {
    next.splice(end, 0, { content: [part], role: "tool" });
  }
  return next;
}

function findCall(
  messages: readonly ModelMessage[],
  callId: string,
): { readonly call: ToolCallPart; readonly index: number } | undefined {
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const call = message.content.find(
      (content): content is ToolCallPart => content.type === "tool-call" && content.toolCallId === callId,
    );
    if (call !== undefined) return { call, index };
  }
  return undefined;
}
