// Preserve the principal before AI SDK roles turn deliveries into user text.
import type { ModelMessage } from "ai";

import type { SessionView } from "#protocol/session-projection/tables.js";

import { coveredHistoryLength, type SessionModelContext } from "../../context/engine/context-engine.js";
import { sessionModelHistory, type SessionModelMessageProjectionOptions } from "../../harness/messages.js";

export interface TranscriptEntry {
  readonly author: "user" | "agent" | "history" | "assistant" | "tool" | "host";
  readonly content: ModelMessage["content"];
}

export async function collectTranscript(
  view: SessionView,
  options: SessionModelMessageProjectionOptions = {},
  checkpoint: Awaited<ReturnType<SessionModelContext["loadCheckpoint"]>> = null,
): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  const history = sessionModelHistory(view);
  for (const item of history.slice(coveredHistoryLength(history, view.position, checkpoint))) {
    for (const message of await item.project(options)) {
      const author =
        item.source === "model"
          ? message.role === "assistant" || message.role === "tool"
            ? message.role
            : "host"
          : item.source;
      entries.push({ author, content: message.content });
    }
  }
  return entries;
}
