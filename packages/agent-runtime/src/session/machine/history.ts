import type { ModelMessage } from "ai";

export function assertAnswersFollowCalls(history: readonly ModelMessage[]): void {
  const calls = new Set<string>();
  const answered = new Set<string>();
  for (const [index, message] of history.entries()) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call") calls.add(part.toolCallId);
      if (part.type !== "tool-result") continue;
      if (!calls.has(part.toolCallId)) {
        throw new Error(
          `History message ${index} answers tool call ${part.toolCallId}, which no earlier message made.`,
        );
      }
      if (answered.has(part.toolCallId)) {
        throw new Error(`History message ${index} answers tool call ${part.toolCallId} a second time.`);
      }
      answered.add(part.toolCallId);
    }
  }
}
