import { API_BASE_URL } from "./http";

/** AI SDK UIMessage stream endpoint; the caller owns the fetch/SSE lifecycle. */
export function conversationStreamUrl(conversationId: string, product: "chat" | "canvas"): string {
  return `${API_BASE_URL}/api/${product}-server/conversations/${encodeURIComponent(conversationId)}/stream`;
}

/** One connection carries every descendant of the authorized root conversation. */
export function conversationDelegatedTreeStreamUrl(conversationId: string, product: "chat" | "canvas"): string {
  return `${API_BASE_URL}/api/${product}-server/conversations/${encodeURIComponent(conversationId)}/agents/stream`;
}
