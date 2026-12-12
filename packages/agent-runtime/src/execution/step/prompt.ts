import type { ModelMessage } from "ai";

/** Keep client context before the earliest open provider exchange, including split assistant messages. */
export function withClientContext(
  messages: readonly ModelMessage[],
  content: string,
  pending: ReadonlySet<string>,
): ModelMessage[] {
  let index = messages.length;
  if (pending.size) {
    index = messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "tool-call" && pending.has(part.toolCallId)),
    );
    if (index === -1) throw new Error("Missing pending provider call in the model context");
    while (index > 0 && messages[index - 1]?.role === "assistant") index--;
  }
  return [...messages.slice(0, index), { role: "user", content }, ...messages.slice(index)];
}
