import { isToolUIPart } from "ai";
import { useCallback, useState } from "react";

import type { ChatUIMessage } from "../lib/chat-message";
import { toolSettled } from "../lib/conversation-messages";
import { visibleMessageParts } from "./ChatPlanState";
import { readMCPAppView } from "./MCPAppView";

export function useExpandedTurns(scope: string) {
  const [state, setState] = useState<{ scope: string; opened: Set<string> }>();
  const toggle = useCallback(
    (id: string) => {
      setState((previous) => {
        const opened = new Set(previous?.scope === scope ? previous.opened : undefined);
        if (!opened.delete(id)) opened.add(id);
        return { scope, opened };
      });
    },
    [scope],
  );
  return { opened: state?.scope === scope ? state.opened : undefined, toggle };
}

type TurnParts = {
  visible: ReturnType<typeof visibleMessageParts>;
  summary?: ReturnType<typeof visibleMessageParts>;
  answer: ChatUIMessage["parts"];
  answerIndex?: number;
};

const cache = new WeakMap<ChatUIMessage, TurnParts>();

// Only an explicit finish settles a turn. Waiting for input can also leave
// the transport idle. Keep original indexes for citations, images and row keys.
export function turnParts(message: ChatUIMessage): TurnParts {
  const cached = cache.get(message);
  if (cached) return cached;
  const visible = visibleMessageParts(message.parts);
  const result: TurnParts = { visible, answer: message.parts };
  cache.set(message, result);
  const status = message.metadata?.status;
  if (
    message.role !== "assistant" ||
    (!message.metadata?.fork && status !== "completed" && status !== "failed" && status !== "cancelled")
  )
    return result;

  let answerStart = 0;
  let hasFiles = false;
  for (const [index, part] of message.parts.entries()) {
    if (isToolUIPart(part) && !toolSettled(part)) return result;
    if (part.type === "data-file" && !part.data.deleted) hasFiles = true;
    if (part.type === "step-start" || part.type === "steering-message" || isToolUIPart(part)) answerStart = index + 1;
  }
  const summary = visible.map((part, index) => {
    if (!part || part.type === "file" || (part.type === "text" && index >= answerStart)) return part;
    if (isToolUIPart(part) && readMCPAppView(part)) return part;
    return null;
  });
  // An answer can consist entirely of files. In that case the transcript
  // keeps the disclosure/empty row (-1) even when all tools are folded.
  if (hasFiles) {
    const textIndex = summary.findIndex((part) => part?.type === "text");
    result.answerIndex = textIndex >= 0 ? textIndex : summary.findIndex(Boolean);
  }
  if (visible.some((part, index) => part && !summary[index])) {
    result.summary = summary;
    result.answer = summary.filter((part) => part !== null);
  }
  return result;
}
