// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { ModelMessage } from "ai";

/** A pure model-history edit. Durable history is rebuilt from committed Runtime facts. */
export type HistoryChange =
  | { readonly append: readonly ModelMessage[] }
  | { readonly extend: readonly ModelMessage[] }
  | { readonly rewrite: readonly ModelMessage[] };

export function applyHistoryChange(history: readonly ModelMessage[], change: HistoryChange): readonly ModelMessage[] {
  const next =
    "append" in change ? [...history, ...change.append] : "extend" in change ? [...change.extend] : [...change.rewrite];
  if ("extend" in change) assertKeeps(history, next);
  assertAnswersFollowCalls(next);
  return Object.freeze(next);
}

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

function assertKeeps(previous: readonly ModelMessage[], next: readonly ModelMessage[]): void {
  let at = 0;
  for (const [index, message] of previous.entries()) {
    while (at < next.length && !sameMessage(message, next[at])) at += 1;
    if (at === next.length) {
      throw new Error(
        `History was extended without message ${index} (${message.role}); changing earlier messages requires a rewrite.`,
      );
    }
    at += 1;
  }
}

function sameMessage(a: ModelMessage, b: ModelMessage | undefined): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}
