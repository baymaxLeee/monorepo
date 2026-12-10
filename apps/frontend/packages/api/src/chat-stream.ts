import { API_BASE_URL } from "./http";

/** AI SDK UIMessage stream endpoint; the caller owns the fetch/SSE lifecycle. */
export function conversationStreamUrl(conversationId: string): string {
  return `${API_BASE_URL}/api/chat-server/conversations/${encodeURIComponent(conversationId)}/stream`;
}

export function conversationDelegatedTaskStreamUrl(
  conversationId: string,
  taskId: string,
  options: { parentSessionId?: string; cursor?: number } = {},
): string {
  const query = new URLSearchParams();
  if (options.parentSessionId) query.set("parent_session_id", options.parentSessionId);
  if (options.cursor !== undefined) query.set("cursor", String(options.cursor));
  const suffix = query.size ? `?${query.toString()}` : "";
  return `${API_BASE_URL}/api/chat-server/conversations/${encodeURIComponent(conversationId)}/agents/tasks/${encodeURIComponent(taskId)}/stream${suffix}`;
}
