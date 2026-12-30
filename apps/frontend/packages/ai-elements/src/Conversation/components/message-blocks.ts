import { isToolUIPart } from "ai/ui";
import { useCallback, useState } from "react";

import type { ChatUIMessage } from "../lib/chat-message";
import { toolSettled } from "../lib/conversation-messages";
import { visibleMessageParts } from "./ChatPlanState";
import { projectToolGroups } from "./tool-groups";

export function useExpandedBlocks(scope: string) {
  const [state, setState] = useState<{ scope: string; opened: Map<string, boolean> }>();
  const toggle = useCallback(
    (id: string, open: boolean) => {
      setState((previous) => {
        const opened = new Map(previous?.scope === scope ? previous.opened : undefined);
        opened.set(id, open);
        return { scope, opened };
      });
    },
    [scope],
  );
  return { opened: state?.scope === scope ? state.opened : undefined, toggle };
}

function projectMessage(message: ChatUIMessage) {
  const visible = visibleMessageParts(message.parts);
  const status = message.metadata?.status;
  const settled =
    message.role === "assistant" &&
    (!!message.metadata?.fork || status === "completed" || status === "failed" || status === "cancelled") &&
    message.parts.every((part) => !isToolUIPart(part) || toolSettled(part));
  return { visible, settled, ...projectToolGroups(message, visible) };
}

const cache = new WeakMap<ChatUIMessage, ReturnType<typeof projectMessage>>();

export function messageBlocks(message: ChatUIMessage) {
  const cached = cache.get(message);
  if (cached) return cached;
  const result = projectMessage(message);
  cache.set(message, result);
  return result;
}
