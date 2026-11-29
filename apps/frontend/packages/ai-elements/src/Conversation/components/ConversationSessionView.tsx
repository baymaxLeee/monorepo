import type { PromptInputRef } from "@repo/ai-elements/prompt-input";
import { getDesktopBridge } from "@repo/runtime/desktop";
import { type MouseEvent, type RefObject, type ComponentProps, type ReactNode, useCallback, useState } from "react";

import { type ClientToolContinuation, useClientToolContinuation } from "../hooks/useClientToolContinuation";
import { useSourceAction } from "../hooks/useSourceAction";
import { MCPAppContext, type createMCPAppContext } from "../lib/mcp-app-context";
import { ChatImagePreview } from "./ChatImagePreview";
import type { ActiveTodoList } from "./ChatPlanState";
import { ChatStream } from "./ChatStream";
import { MCPAppComposer } from "./MCPAppView";
import { PendingInputStack, type PendingAgentInput } from "./PendingInputStack";

type ActivePlanState = { conversationId: string; plan: ActiveTodoList };

// Electron denies new renderer windows. Its existing top-level navigation
// handler opens external HTTP(S) links in the system browser.
function openDesktopLink(event: MouseEvent<HTMLDivElement>) {
  if (event.defaultPrevented || !getDesktopBridge() || !(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>('a[target="_blank"][href]');
  if (!link || !["http:", "https:"].includes(link.protocol) || link.origin === window.location.origin) return;
  event.preventDefault();
  window.location.assign(link.href);
}

export function ConversationSessionView({
  title,
  issue,
  composer,
  overlay,
  pendingInputs,
  promptRef,
  appContext,
  clientToolContinuation,
  ...stream
}: Omit<ComponentProps<typeof ChatStream>, "onAnswerClientTool" | "onToolApproval"> & {
  title: string;
  issue?: ReactNode;
  composer: (activePlan: ActiveTodoList | null) => ReactNode;
  overlay?: ReactNode;
  appContext?: ReturnType<typeof createMCPAppContext>;
  promptRef?: RefObject<PromptInputRef | null>;
  pendingInputs?: readonly PendingAgentInput[];
  clientToolContinuation: ClientToolContinuation;
}) {
  const [activePlan, setActivePlan] = useState<ActivePlanState | null>(null);
  const conversationId = stream.conversationId;
  const onActivePlanChange = useCallback(
    (plan: ActiveTodoList | null) => {
      setActivePlan((current) => {
        if (!plan) return current?.conversationId === conversationId ? null : current;
        if (current?.conversationId === conversationId && current.plan.revision === plan.revision) return current;
        return { conversationId, plan };
      });
    },
    [conversationId],
  );
  const resolveSourceAction = useSourceAction(conversationId);
  const displayedPlan = activePlan?.conversationId === conversationId ? activePlan.plan : null;
  const continuation = useClientToolContinuation(stream.chat, clientToolContinuation);
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" onClick={openDesktopLink}>
      <h1 className="sr-only">{title}</h1>
      <MCPAppContext.Provider value={appContext}>
        <MCPAppComposer.Provider value={promptRef}>
          <ChatStream
            resolveSourceAction={resolveSourceAction}
            {...stream}
            onActivePlanChange={onActivePlanChange}
            {...continuation}
          />
        </MCPAppComposer.Provider>
      </MCPAppContext.Provider>
      <PendingInputStack inputs={pendingInputs ?? []} />
      {issue}
      {composer(displayedPlan)}
      <ChatImagePreview sessionId={conversationId} />
      {overlay}
    </div>
  );
}
