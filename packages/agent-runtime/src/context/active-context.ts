import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";

import { estimateTextTokens } from "./token-estimate.js";

/** Matches Codex's conservative original-image patch ceiling without charging transport encoding as text. */
export const MODEL_MEDIA_TOKEN_RESERVATION = 10_000;

export interface ActiveContextUsageBoundary {
  activeContextTokens: number;
  throughMessageId: string;
}

type ContextMessage = ModelMessage | LanguageModelV4Prompt[number];

export function serializeModelMessage(message: ContextMessage) {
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

export function estimateModelContextTokens(messages: readonly ContextMessage[]): number {
  return messages.reduce((sum, message) => {
    try {
      return (
        sum +
        estimateTextTokens(serializeModelMessage(message)) +
        mediaPartCount(message) * MODEL_MEDIA_TOKEN_RESERVATION +
        64
      );
    } catch {
      return sum + 256;
    }
  }, 0);
}

function mediaPartCount(value: unknown, seen = new Set<object>()): number {
  if (value === null || typeof value !== "object") return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + mediaPartCount(item, seen), 0);
  const record = value as Record<string, unknown>;
  const media = record.type === "file" || record.type === "image" || record.type === "reasoning-file" ? 1 : 0;
  return (
    media +
    Object.entries(record).reduce(
      (sum, [key, item]) =>
        key === "providerOptions" || key === "data" || key === "image" ? sum : sum + mediaPartCount(item, seen),
      0,
    )
  );
}

/** Active-context token accounting.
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
