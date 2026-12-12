// Preserve the principal before AI SDK roles turn deliveries into user text.
import type { ModelMessage } from "ai";

import type { SessionHistoryItem } from "../../harness/messages.js";

export interface TranscriptEntry {
  readonly author: "user" | "agent" | "history" | "assistant" | "tool" | "host";
  readonly content: ModelMessage["content"];
}

function attributeMessages(source: SessionHistoryItem["source"], messages: readonly ModelMessage[]): TranscriptEntry[] {
  return messages.map(({ role, content }) => ({
    author: source !== "model" ? source : role === "assistant" || role === "tool" ? role : "host",
    content,
  }));
}

/** Keep live instructions and human decisions in their original roles across a cut.
 * A summary or opaque provider item can never establish authorization. */
export async function collectTranscript(
  history: readonly SessionHistoryItem[],
  start = 0,
  turnId?: string,
  project: (index: number) => Promise<ModelMessage[]> = (index) => history[index]!.project({}),
  signal?: AbortSignal,
): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  for (const [index, item] of history.entries()) {
    signal?.throwIfAborted();
    if (index < start) {
      if (item.turnId !== turnId) continue;
      if (item.approvalReceipt) entries.push({ author: "host", content: item.approvalReceipt.content });
      if (!item.id.startsWith("delivery:")) continue;
    }
    entries.push(...attributeMessages(item.source, await project(index)));
  }
  return entries;
}
