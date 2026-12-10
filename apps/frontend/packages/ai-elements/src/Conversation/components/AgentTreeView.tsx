import { getToolName, isToolUIPart } from "ai";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  type InteractionResponseController,
  useInteractionResponseController,
} from "../hooks/useInteractionResponseController";
import { AgentTreeStream, childStreamKey } from "../lib/agent-tree-stream";
import type { ChatUIMessage } from "../lib/chat-message";
import { ConversationHostContext } from "../lib/session-host";
import { isExecutionRequest, SessionApproval } from "./SessionApproval";

interface AgentTreeView {
  tree: AgentTreeStream;
  conversationId: string;
  rootController?: InteractionResponseController;
  rootMessages: readonly ChatUIMessage[];
}
const AgentTreeContext = createContext<AgentTreeView | null>(null);
const emptySnapshot: ReturnType<AgentTreeStream["getSnapshot"]> = new Map();
const emptySubscribe = () => () => {};
const getEmptySnapshot = () => emptySnapshot;

export function AgentTreeProvider({
  conversationId,
  rootMessages = [],
  rootController,
  children,
}: {
  conversationId: string;
  rootMessages?: readonly ChatUIMessage[];
  rootController?: InteractionResponseController;
  children: ReactNode;
}) {
  const host = useContext(ConversationHostContext);
  const bridge = host?.kind === "local" ? host.bridge : undefined;
  const tree = useMemo(
    () => new AgentTreeStream(bridge ? { kind: "local", bridge } : { kind: "cloud" }, conversationId),
    [bridge, conversationId],
  );
  useEffect(() => {
    tree.start();
    return () => tree.dispose();
  }, [tree]);
  const value = useMemo(
    () => ({ tree, conversationId, rootController, rootMessages }),
    [tree, conversationId, rootController, rootMessages],
  );
  return <AgentTreeContext.Provider value={value}>{children}</AgentTreeContext.Provider>;
}

/** Called by the only live SDK subscriber; the session shell owns its lifetime. */
export function AgentTreeObserver({ messages }: { messages: readonly ChatUIMessage[] }) {
  const view = useContext(AgentTreeContext);
  const tree = view?.tree;
  useEffect(() => tree?.observe(messages), [tree, messages]);
  return null;
}

export function useChildStream(taskId: string, parentSessionId?: string) {
  const view = useContext(AgentTreeContext);
  if (!view) throw new Error("缺少顶层会话树订阅");
  const { tree } = view;
  const key = childStreamKey(taskId, parentSessionId);
  return useSyncExternalStore(tree.subscribe, () => tree.getSnapshot().get(key));
}

/** Child bindings stay source-owned. Only their presentation is lifted to the root. */
export function useAgentTreeApprovals() {
  const view = useContext(AgentTreeContext);
  const snapshot = useSyncExternalStore(
    view?.tree.subscribe ?? emptySubscribe,
    view?.tree.getSnapshot ?? getEmptySnapshot,
  );
  const host = useContext(ConversationHostContext);
  const requests = useMemo(
    () =>
      [...snapshot.values()].flatMap(({ name, frame }) =>
        (frame?.interactionBindings ?? []).filter(isExecutionRequest).map((binding) => ({
          name,
          binding,
          messages: frame!.messages,
        })),
      ),
    [snapshot],
  );
  const bindings = useMemo(() => requests.map(({ binding }) => binding), [requests]);
  const controller = useInteractionResponseController({
    conversationId: view?.conversationId ?? "",
    bindings,
    submitInteractionResponse: host?.submitInteractionResponse,
  });
  const rootController = view?.rootController;
  const all = [
    ...(rootController?.bindings
      .filter(isExecutionRequest)
      .map((binding) => ({ name: "主 Agent", binding, messages: view!.rootMessages, controller: rootController })) ??
      []),
    ...requests.map((request) => ({ ...request, controller })),
  ].filter(
    ({ binding, controller }) =>
      controller.responseStateFor(binding.assistantMessageId, binding.toolCallId, binding) !== "accepted",
  );
  const open = new Map(
    all.map((request) => {
      const { sourceSessionId, interactionId, subjectRevision } = request.binding;
      return [JSON.stringify([sourceSessionId, interactionId, subjectRevision]), request] as const;
    }),
  );
  // Codex keeps the current overlay and takes the newest waiting request next.
  // Only display order lives here. Every response still uses the current source binding.
  const [order, setOrder] = useState<readonly string[]>([]);
  const known = new Set(order);
  const arrivals = [...open.keys()].filter((key) => !known.has(key));
  const [current, ...waiting] = order;
  const active = current && open.has(current) ? current : !current ? arrivals.shift() : undefined;
  const next = [...(active ? [active] : []), ...arrivals.reverse(), ...waiting.filter((key) => open.has(key))];
  if (order.length !== next.length || next.some((key, index) => key !== order[index])) setOrder(next);

  const key = next[0];
  const request = key && open.get(key);
  if (!request) return null;
  const { name, binding, messages } = request;
  const part = messages
    .find((message) => message.id === binding.assistantMessageId)
    ?.parts.find((part) => isToolUIPart(part) && part.toolCallId === binding.toolCallId);
  return (
    <section aria-label="会话审批" data-agent-hidden>
      <SessionApproval
        key={key}
        binding={binding}
        controller={request.controller}
        source={name}
        waitingCount={next.length - 1}
        toolName={part && isToolUIPart(part) ? getToolName(part) : undefined}
        input={part && isToolUIPart(part) ? part.input : undefined}
      />
    </section>
  );
}
