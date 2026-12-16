import { Button } from "@repo/design-system";
import { replaceEqualDeep } from "@tanstack/react-query";
import { getToolName, isToolUIPart } from "ai";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  type InteractionPresentationBinding,
  type InteractionResponseController,
  useInteractionResponseController,
} from "../hooks/useInteractionResponseController";
import { AgentTreeStream, childStreamKey, type ChildStreamSnapshot } from "../lib/agent-tree-stream";
import type { ChatUIMessage } from "../lib/chat-message";
import { useConversationProduct } from "../lib/product";
import { ConversationHostContext } from "../lib/session-host";
import { isExecutionRequest, SessionApproval } from "./SessionApproval";

interface RootApprovals {
  conversationId: string;
  rootController?: InteractionResponseController;
  rootMessages: readonly ChatUIMessage[];
}
const AgentTreeContext = createContext<AgentTreeStream | null>(null);
const RootApprovalContext = createContext<RootApprovals | null>(null);
const emptySubscribe = () => () => {};
const emptyMessages: readonly ChatUIMessage[] = [];

export function AgentTreeProvider({
  conversationId,
  rootMessages = emptyMessages,
  rootController,
  children,
}: {
  conversationId: string;
  rootMessages?: readonly ChatUIMessage[];
  rootController?: InteractionResponseController;
  children: ReactNode;
}) {
  const host = useContext(ConversationHostContext);
  const { product } = useConversationProduct();
  const bridge = host?.kind === "local" ? host.bridge : undefined;
  const tree = useMemo(
    () => new AgentTreeStream(bridge ? { kind: "local", bridge } : { kind: "cloud", product }, conversationId),
    [bridge, conversationId, product],
  );
  useEffect(() => {
    tree.start();
    return () => tree.dispose();
  }, [tree]);
  const value = useMemo(
    () => ({ conversationId, rootController, rootMessages }),
    [conversationId, rootController, rootMessages],
  );
  return (
    <AgentTreeContext.Provider value={tree}>
      <RootApprovalContext.Provider value={value}>{children}</RootApprovalContext.Provider>
    </AgentTreeContext.Provider>
  );
}

/** Called by the only live SDK subscriber; the session shell owns its lifetime. */
export function AgentTreeObserver({ messages }: { messages: readonly ChatUIMessage[] }) {
  const tree = useContext(AgentTreeContext);
  useEffect(() => tree?.observe(messages), [tree, messages]);
  return null;
}

export function useChildStream<T>(
  taskId: string,
  parentSessionId: string | undefined,
  select: (child: ChildStreamSnapshot | undefined, cloudError: string | undefined) => T,
) {
  const tree = useContext(AgentTreeContext);
  if (!tree) throw new Error("缺少顶层会话树订阅");
  const key = childStreamKey(taskId, parentSessionId);
  return useSyncExternalStore(tree.subscribe, () => select(tree.getSnapshot().get(key), tree.getCloudError()));
}

// One cloud connection serves every card, including virtualized descendants.
// A desktop connection failure belongs only to its individual task.
export function AgentTreeConnectionIssue() {
  const tree = useContext(AgentTreeContext);
  const error = useSyncExternalStore(tree?.subscribe ?? emptySubscribe, tree?.getCloudError ?? (() => undefined));
  if (!error || !tree) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-background px-3 py-2 text-sm"
    >
      <span className="text-destructive">{error}</span>
      <Button type="button" variant="outline" size="sm" onClick={tree.retryCloud}>
        重新连接
      </Button>
    </div>
  );
}

function approvalRequest(name: string, binding: InteractionPresentationBinding, messages: readonly ChatUIMessage[]) {
  const part = messages
    .find((message) => message.id === binding.assistantMessageId)
    ?.parts.find((part) => isToolUIPart(part) && part.toolCallId === binding.toolCallId);
  return {
    name,
    binding,
    toolName: part && isToolUIPart(part) ? getToolName(part) : undefined,
    input: part && isToolUIPart(part) ? part.input : undefined,
  };
}

// A child frame contains its entire transcript. Only compare the fields that
// the approval overlay actually consumes, including changes to an open request.
function childApprovalSelector(tree: AgentTreeStream | null) {
  let last: ReturnType<AgentTreeStream["getSnapshot"]> | undefined;
  let requests: ReturnType<typeof approvalRequest>[] = [];
  return () => {
    const snapshot = tree?.getSnapshot();
    if (!snapshot || last === snapshot) return requests;
    last = snapshot;
    const next: typeof requests = [];
    for (const { name, frame } of snapshot.values()) {
      if (!frame?.interactionBindings.length) continue;
      for (const binding of frame.interactionBindings) {
        if (isExecutionRequest(binding)) next.push(approvalRequest(name, binding, frame.messages));
      }
    }
    requests = replaceEqualDeep(requests, next);
    return requests;
  };
}

/** Child bindings stay source-owned. Only their presentation is lifted to the root. */
export function useAgentTreeApprovals() {
  const tree = useContext(AgentTreeContext);
  const view = useContext(RootApprovalContext);
  const selectRequests = useMemo(() => childApprovalSelector(tree), [tree]);
  const requests = useSyncExternalStore(tree?.subscribe ?? emptySubscribe, selectRequests);
  const host = useContext(ConversationHostContext);
  const bindings = useMemo(() => requests.map(({ binding }) => binding), [requests]);
  const controller = useInteractionResponseController({
    conversationId: view?.conversationId ?? "",
    bindings,
    submitInteractionResponse: host?.submitInteractionResponse,
  });
  const rootController = view?.rootController;
  const all = [
    ...(rootController?.bindings.filter(isExecutionRequest).map((binding) => ({
      ...approvalRequest("主 Agent", binding, view!.rootMessages),
      controller: rootController,
    })) ?? []),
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
  // Keep the current overlay open, then show the newest waiting request.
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
  const { name, binding, toolName, input } = request;
  return (
    <section aria-label="会话审批" data-agent-hidden>
      <SessionApproval
        key={key}
        binding={binding}
        controller={request.controller}
        source={name}
        waitingCount={next.length - 1}
        toolName={toolName}
        input={input}
      />
    </section>
  );
}
