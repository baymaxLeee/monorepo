import { validateModelMessages, type ModelMessage } from "ai";

/** Inspection may see in-flight work. A model request may only leave provider calls open. */
export function assertValidModelHistory(
  messages: readonly ModelMessage[],
  purpose: "inspection" | "sampling",
  previousMessages?: readonly ModelMessage[],
): void {
  const result = validateModelMessages({
    messages,
    previousMessages,
    allowTrailingPendingToolCalls: purpose === "inspection",
  });
  if (!result.valid) {
    // SDK diagnostics may include model-supplied identifiers and tool names.
    const { code, messageIndex } = result.issues[0];
    throw new Error(`Invalid model history (${code}) at message ${messageIndex ?? "unknown"}`);
  }
}
