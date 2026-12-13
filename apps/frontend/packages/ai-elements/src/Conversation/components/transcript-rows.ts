import { isToolUIPart } from "ai";

import type { ChatUIMessage } from "../lib/chat-message";
import { turnParts } from "./turn-parts";

type MessageRow = {
  kind: "message";
  key: string;
  message: ChatUIMessage;
  partIndex?: number;
  expanded?: boolean;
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

function messageRows(
  message: ChatUIMessage,
  previous: ChatUIMessage | undefined,
  pending: boolean,
  opened?: ReadonlySet<string>,
): MessageRow[] {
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
  const { visible, summary } = turnParts(message);
  const expanded = opened?.has(message.id) ?? false;
  const parts = (expanded || !summary ? visible : summary).flatMap((part, index) => (part ? [index] : []));
  // Keep the disclosure and the answer on separate, stable measured rows.
  // Reusing the answer's row for a tool briefly shrinks the scroll range.
  if (summary || !parts.length) parts.unshift(-1);
  return parts.map((partIndex, rowIndex) => ({
    kind: "message",
    key:
      rowIndex === 0 && previous?.role === "user"
        ? `reply:${previous.id}`
        : rowIndex === 0 && summary
          ? `turn:${message.id}`
          : partRowKey(message, partIndex),
    message,
    partIndex,
    expanded,
    pending: false,
    showHeader: rowIndex === 0,
    showFooter: rowIndex === parts.length - 1,
    turnStart: rowIndex === 0,
  }));
}

// The SDK replaces the live tail. Older query pages and the settled prefix
// are immutable. Rebuild their rows on replacement, including edits and forks.
export function createTranscriptIndex() {
  let previousHistory: readonly ChatUIMessage[] | undefined;
  let previousOpened: ReadonlySet<string> | undefined;
  let previousPrefix: ChatUIMessage[] = [];
  let prefix: MessageRow[] = [];
  let keys: string[] = [];
  let getItemKey = (index: number): string => `missing:${index}`;

  return (
    history: readonly ChatUIMessage[],
    messages: readonly ChatUIMessage[],
    {
      busy,
      loading,
      footer,
      opened,
    }: { busy: boolean; loading: boolean; footer: boolean; opened?: ReadonlySet<string> },
  ) => {
    const prefixChanged =
      history !== previousHistory ||
      opened !== previousOpened ||
      previousPrefix.length !== Math.max(0, messages.length - 1) ||
      previousPrefix.some((message, index) => messages[index] !== message);
    if (prefixChanged) {
      previousHistory = history;
      previousOpened = opened;
      previousPrefix = messages.slice(0, -1);
      const settled = history.concat(previousPrefix);
      prefix = settled.flatMap((message, index) => messageRows(message, settled[index - 1], false, opened));
    }

    const last = messages.at(-1);
    const tail: TranscriptRow[] = last
      ? messageRows(last, previousPrefix.at(-1) ?? history.at(-1), busy && isPendingAssistantMessage(last), opened)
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
