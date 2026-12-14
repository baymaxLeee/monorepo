import type { LocalSessionPage, LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";

import { messageText, safeText } from "./messages.ts";

export async function* listSessions(connection: LocalClient, signal: AbortSignal) {
  let cursor: LocalSessionPage["nextCursor"] = null;
  do {
    const page: LocalSessionPage = await connection.call("list", cursor ? { cursor } : {});
    yield* page.items;
    cursor = page.nextCursor;
  } while (cursor && !signal.aborted);
}

export interface SessionTreeNode {
  entry: {
    id: string;
    parentId: string | null;
    role: "user" | "assistant";
    text: string;
    target: string | null;
    draft?: string;
  };
  children: SessionTreeNode[];
}

// The host exposes full messages on the selected path and leaf references for its alternatives.
export function sessionTree({ messages, branches }: Pick<LocalSessionSnapshot, "messages" | "branches">) {
  const nodes = new Map<string, SessionTreeNode>();
  const roots: SessionTreeNode[] = [];
  const prompts: SessionTreeNode["entry"][] = [];
  let parentId: string | null = null;
  let lastAnswer: string | null = null;
  for (const { id, role, parts } of messages) {
    if (role === "system") continue;
    const text = safeText(messageText(parts));
    if (role === "assistant") lastAnswer = id;
    const entry: SessionTreeNode["entry"] = { id, role, text, parentId, target: lastAnswer };
    if (role === "user") {
      entry.draft = safeText(messageText(parts.filter((part) => part.type === "text")));
      prompts.push(entry);
    }
    nodes.set(id, { entry, children: [] });
    parentId = id;
  }
  for (const group of branches) {
    const parentId = nodes.get(group.selected_message_id)?.entry.parentId ?? group.parent_message_id;
    for (const candidate of group.candidates) {
      const { message_id: id, role, leaf_message_id: target, created_at } = candidate;
      if (nodes.has(id) || role === "system") continue;
      const text = safeText(`${created_at} · ${id}`);
      nodes.set(id, { entry: { id, role, text, parentId, target }, children: [] });
    }
  }
  for (const node of nodes.values()) {
    const parent = node.entry.parentId ? nodes.get(node.entry.parentId) : undefined;
    (parent?.children ?? roots).push(node);
  }
  return { roots, nodes, prompts, leaf: messages.at(-1)?.id };
}

export type SessionDestination =
  | { type: "resume"; id: string }
  | { type: "new"; draft?: string }
  | { type: "fork"; target: string; draft?: string }
  | { type: "select"; expectedLeaf: string; target: string; draft?: string };
