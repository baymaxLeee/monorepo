import { isToolUIPart } from "ai/ui";

import type { ChatUIMessage } from "../lib/chat-message";
import { messageBlocks } from "./message-blocks";
import { displayBlocks, type DisplayBlock } from "./tool-groups";

type MessageRow = {
  kind: "message";
  key: string;
  message: ChatUIMessage;
  block?: DisplayBlock;
  insideGroup?: boolean;
  pending: boolean;
  showHeader: boolean;
  showFooter: boolean;
};

export type TranscriptRow =
  | MessageRow
  | { kind: "loading"; key: string }
  | { kind: "empty"; key: string }
  | { kind: "pending"; key: string }
  | { kind: "footer"; key: string };

export function partRowKey(message: ChatUIMessage, index: number) {
  const part = message.parts[index];
  if (!part) return `${message.id}:empty:${index}`;
  if (isToolUIPart(part)) return `${message.id}:tool:${part.toolCallId}`;
  return `${message.id}:${part.type}:${index}`;
}

export function messageRows(
  message: ChatUIMessage,
  previous: ChatUIMessage | undefined,
  active: boolean,
  opened?: ReadonlyMap<string, boolean>,
): MessageRow[] {
  const assistant = message.role === "assistant";
  const status = message.metadata?.status;
  const live =
    active && assistant && !message.metadata?.fork && !message.metadata?.notice && (!status || status === "streaming");
  const replyKey = assistant && previous?.role === "user" ? `reply:${previous.id}` : undefined;
  // Reuse the submission row through the first reasoning deltas. Neither
  // their text nor their number changes the content or identity of the row.
  const pending =
    live &&
    message.parts.every(
      (part) => part.type === "step-start" || part.type === "reasoning" || (part.type === "text" && !part.text.trim()),
    );
  if (pending || !assistant) {
    return [
      {
        kind: "message",
        key: replyKey ?? `message:${message.id}`,
        message,
        pending,
        showHeader: true,
        showFooter: true,
      },
    ];
  }
  const layout = messageBlocks(message);
  const { nested } = layout;
  const parts = displayBlocks(layout, opened);
  // After commentary, only a live trailing reasoning part can add a status.
  // A subsequent tool or answer takes precedence even if the old part is still streaming.
  const tail = message.parts.at(-1);
  const first = parts[0];
  const collapsed = typeof first === "object" && first.kind === "turn" && !first.open;
  const thinking = live && !collapsed && tail?.type === "reasoning" && tail.state === "streaming";
  if (!parts.length && !thinking) parts.push(-1);
  const rows = parts.map<MessageRow>((block, rowIndex) => {
    const next = parts[rowIndex + 1];
    return {
      kind: "message",
      insideGroup: typeof block === "number" && nested.has(block) && typeof next === "number" && nested.has(next),
      key: rowIndex === 0 && replyKey ? replyKey : typeof block === "number" ? partRowKey(message, block) : block.id,
      block,
      message,
      pending: false,
      showHeader: rowIndex === 0,
      showFooter: !thinking && rowIndex === parts.length - 1,
    };
  });
  if (thinking) {
    rows.push({
      kind: "message",
      key: `${message.id}:thinking`,
      message,
      pending: true,
      showHeader: !rows.length,
      showFooter: true,
    });
  }
  return rows;
}

// The SDK replaces the live tail. Older query pages and the settled prefix
// are immutable. Rebuild their rows on replacement, including edits and forks.
export function createTranscriptIndex() {
  let previousHistory: readonly ChatUIMessage[] | undefined;
  let previousOpened: ReadonlyMap<string, boolean> | undefined;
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
    }: { busy: boolean; loading: boolean; footer: boolean; opened?: ReadonlyMap<string, boolean> },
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
    const tail: TranscriptRow[] = last ? messageRows(last, previousPrefix.at(-1) ?? history.at(-1), busy, opened) : [];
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
