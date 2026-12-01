import type { UIMessage } from "ai";

function defaultFormatMessage(message: UIMessage): string {
  const roleLabel = message.role.charAt(0).toUpperCase() + message.role.slice(1);
  const text = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  return `**${roleLabel}:** ${text}`;
}

export function downloadConversationMarkdown(
  messages: UIMessage[],
  filename = "conversation.md",
  formatMessage: (message: UIMessage, index: number) => string = defaultFormatMessage,
) {
  const markdown = messages.map((message, index) => formatMessage(message, index)).join("\n\n");
  const blob = new Blob([markdown], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
