import type { canvas, chat } from "@repo/api";
import { createContext, useContext } from "react";

type SessionOperations = Pick<
  typeof canvas | typeof chat,
  | "cancelConversationAgentRun"
  | "getConversation"
  | "respondToConversationInteraction"
  | "selectConversationHistory"
  | "callConversationAppTool"
  | "getConversationHistory"
  | "updateConversationAuthorizationMode"
  | "updateConversationModel"
  | "getConversationAgentRunInput"
  | "listConversationAgentRunInputs"
  | "submitConversationAgentRunInput"
  | "getConversationContext"
  | "getConversationFile"
  | "updateConversationFileContent"
  | "authorizeConversationFileDelivery"
  | "completeConversationAttachment"
  | "prepareConversationAttachment"
>;

export type ConversationDetail = Awaited<ReturnType<SessionOperations["getConversation"]>>;
export type ConversationMessage = ConversationDetail["messages"][number];
export type ConversationFile = ConversationDetail["attachments"][number];
export type ReasoningEffort = ConversationDetail["reasoning_effort"];
export type MessageBranchGroup = ConversationDetail["branches"][number];
export type ConversationContextView = NonNullable<
  Awaited<ReturnType<SessionOperations["getConversationContext"]>>["context"]
>;
export type AgentRunInputStatus = Awaited<ReturnType<SessionOperations["getConversationAgentRunInput"]>>;

export interface ConversationProduct {
  product: "chat" | "canvas";
  api: SessionOperations;
  onSummary?: (id: string, update: { title?: string; updatedAt?: string }) => void;
}
export const ConversationProductContext = createContext<ConversationProduct | null>(null);
export function useConversationProduct() {
  const host = useContext(ConversationProductContext);
  if (!host) throw new Error("Missing conversation product provider");
  return host;
}
