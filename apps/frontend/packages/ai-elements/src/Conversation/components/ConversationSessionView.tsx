import type { PromptInputRef } from "@repo/ai-elements/prompt-input";
import { Button } from "@repo/design-system";
import { getDesktopBridge } from "@repo/runtime/desktop";
import { type MouseEvent, type RefObject, type ComponentProps, type ReactNode, useCallback, useState } from "react";

import { type ClientToolContinuation, useClientToolContinuation } from "../hooks/useClientToolContinuation";
import { useMessageFeedback } from "../hooks/useMessageFeedback";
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
  feedbackMode,
  verifyFeedbackReply,
  title,
  headerAction,
  issue,
  composer,
  overlay,
  pendingInputs,
  promptRef,
  appContext,
  clientToolContinuation,
  ...stream
}: Omit<ComponentProps<typeof ChatStream>, "onAnswerClientTool" | "onToolApproval" | "onFeedback" | "ratings"> & {
  feedbackMode: "local" | "cloud";
  verifyFeedbackReply?: Parameters<typeof useMessageFeedback>[2];
  title: string;
  headerAction?: ReactNode;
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
  const feedback = useMessageFeedback(feedbackMode, conversationId, verifyFeedbackReply);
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
      {headerAction ? (
        <header className="flex h-11 shrink-0 items-center gap-3 bg-background px-3 pl-12">
          <h1 title={title} className="min-w-0 flex-1 truncate type-label text-foreground">
            {title}
          </h1>
          {headerAction}
        </header>
      ) : (
        <h1 className="sr-only">{title}</h1>
      )}
      <MCPAppContext.Provider value={appContext}>
        <MCPAppComposer.Provider value={promptRef}>
          <ChatStream
            inputReceipts={pendingInputs?.filter(
              (input) => input.state === "not_delivered" || input.state === "unconfirmed",
            )}
            resolveSourceAction={resolveSourceAction}
            {...stream}
            ratings={feedback.query.data?.ratings}
            onFeedback={feedback.query.data ? feedback.save : undefined}
            onActivePlanChange={onActivePlanChange}
            {...continuation}
          />
        </MCPAppComposer.Provider>
      </MCPAppContext.Provider>
      <PendingInputStack
        inputs={pendingInputs?.filter((input) => input.state === "accepted" || input.state === "dispatching") ?? []}
      />
      {feedback.query.isError && (
        <div role="alert" className="mx-auto flex items-center gap-2 text-sm">
          读取评价失败
          <Button variant="ghost" onClick={() => void feedback.query.refetch()}>
            重试
          </Button>
        </div>
      )}
      {issue}
      {composer(displayedPlan)}
      <ChatImagePreview sessionId={conversationId} />
      {overlay}
    </div>
  );
}
