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

type ToolPart = Extract<ChatUIMessage["parts"][number], { toolCallId: string }>;

export function isClientTool(part: ToolPart): boolean {
  const agent = part.toolMetadata?.agent;
  return (
    !!agent &&
    typeof agent === "object" &&
    !Array.isArray(agent) &&
    "execution" in agent &&
    agent.execution === "client"
  );
}

export function isPendingPageTool(part: ToolPart) {
  return (
    isClientTool(part) &&
    toolUiKind(part) === "agent-ui" &&
    !part.providerExecuted &&
    (part.state === "input-available" || (part.state === "approval-responded" && part.approval.approved))
  );
}

export function isMCPTool(part: ToolPart): boolean {
  const agent = part.toolMetadata?.agent;
  return !!agent && typeof agent === "object" && "source" in agent && agent.source === "mcp";
}

export function toolSettled(part: ToolPart) {
  return (
    part.state === "output-error" ||
    part.state === "output-denied" ||
    (part.state === "output-available" && !part.preliminary)
  );
}

export function toolUiKind(part: ToolPart): string | null {
  const agent = part.toolMetadata?.agent;
  return agent && typeof agent === "object" && "uiKind" in agent && typeof agent.uiKind === "string"
    ? agent.uiKind
    : null;
}
