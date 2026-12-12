import type { PromptInputRef } from "@repo/ai-elements/prompt-input";
import { Button } from "@repo/design-system";
import { getDesktopBridge } from "@repo/runtime/desktop";
import {
  type MouseEvent,
  type RefObject,
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";

import { useMessageFeedback } from "../hooks/useMessageFeedback";
import { useSourceAction } from "../hooks/useSourceAction";
import { MCPAppContext, type createMCPAppContext } from "../lib/mcp-app-context";
import { ConversationHostContext, type ConversationHost } from "../lib/session-host";
import { AgentTreeProvider } from "./AgentTreeView";
import { ChatImagePreview } from "./ChatImagePreview";
import type { ActiveTodoList } from "./ChatPlanState";
import { ChatRuntimeStatus } from "./ChatRuntimeStatus";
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
  host,
  verifyFeedbackReply,
  title,
  headerAction,
  runtimeStatus,
  composer,
  overlay,
  pendingInputs,
  onPendingInputsDelivered,
  promptRef,
  appContext,
  ...stream
}: Omit<ComponentProps<typeof ChatStream>, "onFeedback" | "ratings" | "runtimeFeedback"> & {
  host: ConversationHost;
  verifyFeedbackReply?: Parameters<typeof useMessageFeedback>[2];
  title: string;
  headerAction?: ReactNode;
  runtimeStatus?: ComponentProps<typeof ChatRuntimeStatus>;
  composer: (activePlan: ActiveTodoList | null) => ReactNode;
  overlay?: ReactNode;
  appContext?: ReturnType<typeof createMCPAppContext>;
  promptRef?: RefObject<PromptInputRef | null>;
  pendingInputs?: readonly PendingAgentInput[];
}) {
  const [activePlan, setActivePlan] = useState<ActivePlanState | null>(null);
  const conversationId = stream.conversationId;
  const issue = runtimeStatus?.issue;
  const failureInComposer =
    issue?.kind === "quota" || issue?.kind === "session" || runtimeStatus?.modelRetry?.state === "failed";
  const runtimeActive =
    runtimeStatus?.contextCompaction?.state === "started" || runtimeStatus?.modelRetry?.state === "retrying";
  const [deliveredIds, setDeliveredIds] = useState<ReadonlySet<string>>(() => new Set());
  const outstanding = pendingInputs?.filter((input) => !deliveredIds.has(input.id));
  useEffect(() => {
    if (pendingInputs?.some((input) => deliveredIds.has(input.id))) onPendingInputsDelivered?.(deliveredIds);
  }, [pendingInputs, deliveredIds, onPendingInputsDelivered]);
  const feedback = useMessageFeedback(host.kind, conversationId, verifyFeedbackReply);
  const onActivePlanChange = useCallback(
    (plan: ActiveTodoList | null) => {
      setActivePlan((current) => {
        if (!plan) return current?.conversationId === conversationId ? null : current;
        if (current?.conversationId === conversationId && current.plan === plan) return current;
        return { conversationId, plan };
      });
    },
    [conversationId],
  );
  const resolveSourceAction = useSourceAction(conversationId);
  const displayedPlan = activePlan?.conversationId === conversationId ? activePlan.plan : null;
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
      <ConversationHostContext.Provider value={host}>
        <AgentTreeProvider
          key={conversationId}
          conversationId={conversationId}
          rootController={stream.interactionController}
          rootMessages={stream.chat.messages}
        >
          <MCPAppContext.Provider value={appContext}>
            <MCPAppComposer.Provider value={promptRef}>
              <ChatStream
                inputReceipts={outstanding?.filter((input) => input.state === "not_delivered")}
                resolveSourceAction={resolveSourceAction}
                {...stream}
                runtimeFeedback={failureInComposer ? "failure" : runtimeActive ? "progress" : undefined}
                onPendingInputsDelivered={setDeliveredIds}
                ratings={feedback.query.data?.ratings}
                onFeedback={feedback.query.data ? feedback.save : undefined}
                onActivePlanChange={onActivePlanChange}
              />
            </MCPAppComposer.Provider>
          </MCPAppContext.Provider>
          <PendingInputStack inputs={outstanding?.filter((input) => input.state === "accepted") ?? []} />
          {feedback.query.isError && (
            <div role="alert" className="mx-auto flex items-center gap-2 text-sm">
              读取评价失败
              <Button variant="ghost" onClick={() => void feedback.query.refetch()}>
                重试
              </Button>
            </div>
          )}
          {runtimeStatus && <ChatRuntimeStatus {...runtimeStatus} />}
          {composer(displayedPlan)}
        </AgentTreeProvider>
      </ConversationHostContext.Provider>
      <ChatImagePreview sessionId={conversationId} resolveWorkspaceImage={stream.resolveWorkspaceImage} />
      {overlay}
    </div>
  );
}
