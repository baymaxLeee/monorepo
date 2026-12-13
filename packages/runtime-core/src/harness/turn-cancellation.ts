import { getToolName, isToolUIPart, type UIMessage, type UIMessagePart } from "ai";

type AnyUIMessage = UIMessage<unknown, any, any>;
type AnyPart = UIMessagePart<any, any>;

export function hasNonTerminalOutput(parts: readonly AnyPart[]): boolean {
  return parts.some((part) => {
    if (part.type === "text" || part.type === "reasoning") return part.state === "streaming";
    if (!isToolUIPart(part)) return false;
    return !terminalToolState((part as { readonly state?: string }).state);
  });
}

export function finalizeInterruptedParts<TPart extends AnyPart>(parts: readonly TPart[], errorText: string): TPart[] {
  return parts.map((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return part.state === "streaming" ? ({ ...part, state: "done" } as TPart) : part;
    }
    if (!isToolUIPart(part)) return part;
    const tool = part as unknown as Record<string, unknown>;
    if (terminalToolState(tool.state)) return part;
    const approval = tool.approval;
    const approved =
      approval !== null &&
      typeof approval === "object" &&
      (approval as { readonly approved?: unknown }).approved === true
        ? approval
        : undefined;
    const { approval: _approval, ...withoutApproval } = tool;
    return {
      ...withoutApproval,
      ...(approved === undefined ? {} : { approval: approved }),
      state: "output-error",
      errorText,
      toolName: getToolName(part),
    } as TPart;
  });
}

export function finalizeInterruptedMessages<TMessage extends AnyUIMessage>(
  messages: readonly TMessage[],
  errorText: string,
): TMessage[] {
  return messages.map((message) =>
    message.role === "assistant" && hasNonTerminalOutput(message.parts)
      ? ({ ...message, parts: finalizeInterruptedParts(message.parts, errorText) } as TMessage)
      : message,
  );
}

function terminalToolState(state: unknown): boolean {
  return state === "output-available" || state === "output-error" || state === "output-denied";
}
