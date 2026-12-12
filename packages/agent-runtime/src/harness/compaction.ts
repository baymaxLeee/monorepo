/** AI SDK exposes the stop reason separately from the assistant content. */
import type { FinishReason, ModelMessage } from "ai";

export function summaryText(messages: readonly ModelMessage[], stopReason: FinishReason): string {
  const message = [...messages].reverse().find((message) => message.role === "assistant");
  const parts = message?.content ?? [];
  const calls = typeof parts !== "string" && parts.some((part) => part.type === "tool-call");
  const text = (
    typeof parts === "string" ? parts : parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
  ).trim();
  if (stopReason !== "stop" || calls || !text) throw new Error(summaryFailure(stopReason, calls));
  return text;
}

function summaryFailure(stopReason: FinishReason, calls: boolean): string {
  if (stopReason === "length") return "Summarization hit the token limit; the summary is incomplete";
  if (calls || stopReason === "tool-calls") return "Summarization attempted to call a tool";
  if (stopReason !== "stop") return `Summarization failed: ${stopReason}`;
  return "Summarization produced no text";
}
