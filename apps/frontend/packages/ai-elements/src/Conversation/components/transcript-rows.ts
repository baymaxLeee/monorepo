import { isToolUIPart } from "ai";

import type { ChatUIMessage } from "../lib/chat-message";
import { visibleMessageParts } from "./ChatPlanState";

type MessageRow = {
  kind: "message";
  key: string;
  message: ChatUIMessage;
  partIndex?: number;
  pending: boolean;
  showHeader: boolean;
  showFooter: boolean;
  turnStart: boolean;
};

export type TranscriptRow =
  | MessageRow
  | { kind: "loading"; key: string; turnStart?: boolean }
  | { kind: "empty"; key: string; turnStart?: boolean }
  | { kind: "pending"; key: string; turnStart?: boolean }
  | { kind: "footer"; key: string; turnStart?: boolean };

function isPendingAssistantMessage(message: ChatUIMessage | undefined) {
  if (message?.role !== "assistant") return false;
  return message.parts.every((part) => {
    if (part.type === "text" || part.type === "reasoning") return !part.text.trim();
    return part.type === "step-start";
  });
}

function partRowKey(message: ChatUIMessage, index: number) {
  const part = message.parts[index];
  if (!part) return `${message.id}:empty:${index}`;
  if (isToolUIPart(part)) return `${message.id}:tool:${part.toolCallId}`;
  if (part.type === "reasoning" && part.id) return `${message.id}:reasoning:${part.id}`;
  return `${message.id}:${part.type}:${index}`;
}

function messageRows(message: ChatUIMessage, previous: ChatUIMessage | undefined, pending: boolean): MessageRow[] {
  if (pending || message.role !== "assistant") {
    return [
      {
        kind: "message",
        key:
          previous?.role === "user" && message.role === "assistant" ? `reply:${previous.id}` : `message:${message.id}`,
        message,
        pending,
        showHeader: true,
        showFooter: true,
        turnStart: true,
      },
    ];
  }
  const partIndexes = visibleMessageParts(message.parts).flatMap((part, index) => (part ? [index] : []));
  if (partIndexes.length === 0) partIndexes.push(-1);
  return partIndexes.map((partIndex, rowIndex) => ({
    kind: "message",
    key:
      rowIndex === 0 && previous?.role === "user"
        ? `reply:${previous.id}`
        : partIndex < 0
          ? `message:${message.id}:footer`
          : partRowKey(message, partIndex),
    message,
    partIndex: partIndex < 0 ? undefined : partIndex,
    pending: false,
    showHeader: rowIndex === 0,
    showFooter: rowIndex === partIndexes.length - 1,
    turnStart: rowIndex === 0,
  }));
}

// The SDK replaces the live tail. Older query pages and the settled prefix
// are immutable. Rebuild their rows on replacement, including edits and forks.
export function createTranscriptIndex() {
  let previousHistory: readonly ChatUIMessage[] | undefined;
  let previousPrefix: ChatUIMessage[] = [];
  let prefix: MessageRow[] = [];
  let keys: string[] = [];
  let getItemKey = (index: number): string => `missing:${index}`;

  return (
    history: readonly ChatUIMessage[],
    messages: readonly ChatUIMessage[],
    { busy, loading, footer }: { busy: boolean; loading: boolean; footer: boolean },
  ) => {
    const prefixChanged =
      history !== previousHistory ||
      previousPrefix.length !== Math.max(0, messages.length - 1) ||
      previousPrefix.some((message, index) => messages[index] !== message);
    if (prefixChanged) {
      previousHistory = history;
      previousPrefix = messages.slice(0, -1);
      const settled = history.concat(previousPrefix);
      prefix = settled.flatMap((message, index) => messageRows(message, settled[index - 1], false));
    }

    const last = messages.at(-1);
    const tail: TranscriptRow[] = last
      ? messageRows(last, previousPrefix.at(-1) ?? history.at(-1), busy && isPendingAssistantMessage(last))
      : [];
    if (!prefix.length && !last) {
      tail.push(loading ? { kind: "loading", key: "loading" } : { kind: "empty", key: "empty" });
    } else {
      if (busy && last?.role === "user") tail.push({ kind: "pending", key: `reply:${last.id}` });
      if (footer) tail.push({ kind: "footer", key: "transcript-footer" });
    }

    // TanStack Virtual invalidates its measurements when getItemKey changes.
    // Capture immutable keys, never the new message contents, in the callback.
    const settledRows = prefix;
    if (prefixChanged || keys.length !== tail.length || tail.some((row, i) => row.key !== keys[i])) {
      const tailKeys = tail.map((row) => row.key);
      keys = tailKeys;
      getItemKey = (index) => settledRows[index]?.key ?? tailKeys[index - settledRows.length] ?? `missing:${index}`;
    }
    return {
      count: settledRows.length + tail.length,
      getItemKey,
      at: (index: number): TranscriptRow | undefined => settledRows[index] ?? tail[index - settledRows.length],
    };
  };
}
