import type { ChatUIDataTypes } from "./chat-message";

export type SessionIssue = {
  kind: "connection" | "history" | "cancel" | "quota" | "session" | "local";
  message: string;
};

export function nextSessionSettingsNotice(
  current: ChatUIDataTypes["session-settings"] | null,
  event: ChatUIDataTypes["session-settings"],
): ChatUIDataTypes["session-settings"] | null {
  if (event.effectiveAt === "next-step") return event;
  if (!current) return null;
  return current.settingsRevision === event.settingsRevision &&
    current.providerId === event.providerId &&
    current.reasoningEffort === event.reasoningEffort &&
    current.authorizationMode === event.authorizationMode
    ? null
    : current;
}
