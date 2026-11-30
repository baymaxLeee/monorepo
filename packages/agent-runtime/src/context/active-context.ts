import type { ModelMessage } from "ai";

import { estimateTextTokens } from "./token-estimate.js";

export interface ActiveContextUsageBoundary {
  activeContextTokens: number;
  throughMessageId: string;
}

function serialize(message: ModelMessage) {
  return JSON.stringify(message, function (this: { type?: string }, key, value: unknown) {
    if (key === "providerOptions") return undefined;
    if (
      key === "image" ||
      (key === "data" && (this.type === "file" || this.type === "image" || value instanceof Uint8Array))
    )
      return "[media]";
    return value;
  });
}

export function estimateModelContextTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, message) => {
    try {
      return sum + estimateTextTokens(serialize(message)) + 64;
    } catch {
      return sum + 256;
    }
  }, 0);
}

/** Port of Codex ContextManager::get_total_token_usage accounting.
 *
 * A usable server count covers history through a known boundary. Items added
 * after that boundary remain estimated until a later server sample covers them.
 * A full portable projection remains the fallback and lower bound.
 */
export function resolveActiveContextTokens(input: {
  projectedTokens: number;
  confirmedTokens?: number;
  unreportedTokens?: number;
}) {
  const confirmed = Math.max(0, input.confirmedTokens ?? 0);
  const unreported = Math.max(0, input.unreportedTokens ?? 0);
  return Math.max(0, input.projectedTokens, confirmed + unreported);
}
