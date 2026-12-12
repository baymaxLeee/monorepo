import type { ModelMessage } from "ai";

import { awaitedProviderToolCallIndex } from "../../shared/provider-tool-history.js";

/** Insert context before an outstanding provider exchange.
 * Keep host paths out of the system instructions. */
export function withClientContext(messages: readonly ModelMessage[], content: string): ModelMessage[] {
  const insertionIndex = awaitedProviderToolCallIndex(messages) ?? messages.length;
  return [...messages.slice(0, insertionIndex), { role: "user", content }, ...messages.slice(insertionIndex)];
}
