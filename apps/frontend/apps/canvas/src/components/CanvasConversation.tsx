import type { WorkspaceBridge } from "@repo/ai-elements/agent-ui";
import { ChatSession, ChatWorkspacePanel } from "@repo/ai-elements/conversation";
import { Button } from "@repo/design-system";
import { randomId } from "@repo/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { canvasQueries } from "../queries/canvas";
const pageCapabilities = { client_capabilities: { ui_agent: "ui-sdk" } };

export function CanvasConversation({
  projectId,
  canvasId,
  request,
  page,
}: {
  projectId: string;
  canvasId: string;
  page: WorkspaceBridge;
  request?: { id: string; text: string } | null;
}) {
  const createRequestId = useMemo(() => randomId(), [projectId, canvasId]);
  const conversationQuery = useQuery(canvasQueries.conversation(projectId, canvasId, createRequestId));
  const conversationId = conversationQuery.data?.id;
  if (conversationQuery.isPending) return <div className="p-4 text-sm text-muted-foreground">读取会话…</div>;
  if (conversationQuery.isError)
    return (
      <div className="p-4">
        <Button variant="outline" onClick={() => void conversationQuery.refetch()}>
          会话加载失败，重试
        </Button>
      </div>
    );
  if (!conversationId) return null;
  return (
    <div className="relative flex h-full min-w-0 min-h-0 flex-col overflow-hidden [&_[role=log]>div]:[-ms-overflow-style:none] [&_[role=log]>div]:[scrollbar-width:none] [&_[role=log]>div::-webkit-scrollbar]:hidden">
      <ChatSession
        key={conversationId}
        conversationId={conversationId}
        externalRequest={request}
        requestBody={pageCapabilities}
        clientToolExecutor={page.execute}
        preparePageContext={page.prepareContext}
      />
      <ChatWorkspacePanel conversationId={conversationId} />
    </div>
  );
}
