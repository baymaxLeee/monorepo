import { type ConversationMessage } from "@repo/api/chat";
import { validateUIMessages } from "ai";

import { chatDataPartSchemas, chatMessageMetadataSchema, type ChatUIMessage } from "./chat-message";

export function validateConversationMessages(messages: ConversationMessage[]): Promise<ChatUIMessage[]> {
  return validateChatMessages(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      parts: message.content?.parts,
      ...(message.content?.metadata ? { metadata: message.content.metadata } : {}),
    })),
  );
}

export function validateChatMessages(messages: unknown[]): Promise<ChatUIMessage[]> {
  if (messages.length === 0) return Promise.resolve([]);
  return validateUIMessages<ChatUIMessage>({
    messages,
    metadataSchema: chatMessageMetadataSchema.optional(),
    dataSchemas: chatDataPartSchemas,
  }).catch((cause: unknown) => {
    throw new Error("会话消息格式校验失败，已保留当前内容。", { cause });
  });
}

export function isClientTool(part: Extract<ChatUIMessage["parts"][number], { toolCallId: string }>): boolean {
  const agent = part.toolMetadata?.agent;
  return (
    !!agent &&
    typeof agent === "object" &&
    !Array.isArray(agent) &&
    "execution" in agent &&
    agent.execution === "client"
  );
}

export function toolUiKind(part: Extract<ChatUIMessage["parts"][number], { toolCallId: string }>): string | null {
  const agent = part.toolMetadata?.agent;
  return agent && typeof agent === "object" && "uiKind" in agent && typeof agent.uiKind === "string"
    ? agent.uiKind
    : null;
}
