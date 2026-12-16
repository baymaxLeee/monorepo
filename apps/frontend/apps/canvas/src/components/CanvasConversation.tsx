import {
  ChatSession,
  ChatWorkspacePanel,
  ConversationProductContext,
  type ConversationProduct,
  type ExternalChatRequest,
  prepareCloudConversationRequest,
  ChatComposerControls,
  ExecutionPolicy,
  type AuthorizationMode,
} from "@repo/ai-elements/conversation";
import { ChatPromptInput } from "@repo/ai-elements/conversation/components/ChatPromptInput";
import { useChatModels } from "@repo/ai-elements/conversation/hooks/useChatModels";
import type { PromptInputValue } from "@repo/ai-elements/prompt-input";
import * as canvas from "@repo/api/canvas";
import { Button } from "@repo/design-system";
import { getErrorMessage, randomId } from "@repo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import type { CanvasBridge } from "../pages/studio/agent/bridge";
import { canvasQueries, canvasQueryKeys } from "../queries/canvas";

const host: ConversationProduct = { product: "canvas", api: canvas };
type Props = { projectId: string; canvasId: string; page: CanvasBridge };

export function CanvasConversation(props: Props) {
  return (
    <ConversationProductContext.Provider value={host}>
      <Assistant key={props.canvasId} {...props} />
    </ConversationProductContext.Provider>
  );
}

function Assistant({ projectId, canvasId, page }: Props) {
  const client = useQueryClient();
  const query = useQuery(canvasQueries.conversation(projectId, canvasId));
  const [request, setRequest] = useState<ExternalChatRequest | null>(null);
  const id = query.data?.id;
  if (query.isPending) return <div className="p-4 text-sm text-muted-foreground">读取会话…</div>;
  if (query.isError)
    return (
      <div className="p-4">
        <Button variant="outline" onClick={() => void query.refetch()}>
          会话加载失败，重试
        </Button>
      </div>
    );
  if (!id)
    return (
      <FirstMessage
        projectId={projectId}
        canvasId={canvasId}
        ready={(sessionId, parts) => {
          setRequest({ id: randomId(), parts });
          client.setQueryData(canvasQueryKeys.conversation(projectId, canvasId), { id: sessionId });
        }}
      />
    );
  return (
    <div className="relative flex h-full min-w-0 min-h-0 flex-col overflow-hidden [&_[role=log]>div]:[-ms-overflow-style:none] [&_[role=log]>div]:[scrollbar-width:none] [&_[role=log]>div::-webkit-scrollbar]:hidden">
      <ChatSession key={id} conversationId={id} externalRequest={request} clientToolExecutor={page.execute} />
      <ChatWorkspacePanel conversationId={id} />
    </div>
  );
}
function FirstMessage({
  projectId,
  canvasId,
  ready,
}: Pick<Props, "projectId" | "canvasId"> & {
  ready: (id: string, parts: Awaited<ReturnType<typeof prepareCloudConversationRequest>>) => void;
}) {
  const choices = useChatModels();
  const [model, setModel] = useState<string | null>(null);
  const provider =
    choices.models.find((m) => m.id === model) ?? choices.models.find((m) => m.is_default) ?? choices.models[0];
  const [effort, setEffort] = useState<canvas.ReasoningEffort>("medium");
  const [mode, setMode] = useState<AuthorizationMode>("ask-for-approval");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function send(value: PromptInputValue) {
    if (pending.current || (!value.text.trim() && !value.tokens.length)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!provider) throw new Error("请选择推理模型");
      const { id } = await canvas.canvasStartAssistant(
        projectId,
        canvasId,
        { provider_id: provider.id, reasoning_effort: effort, authorization_mode: mode },
        { skipErrorNotify: true },
      );
      if (!id) throw new Error("未能启动画布助手");
      ready(id, await prepareCloudConversationRequest({ conversationId: id, value, host }));
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col justify-end">
      {error && (
        <p role="alert" className="px-4 text-sm text-destructive">
          {error}
        </p>
      )}
      <ChatPromptInput
        autoFocus
        placeholder="让助手帮你创作…"
        loading={busy}
        disabled={busy}
        maxFiles={8}
        maxFileSize={10 * 1024 * 1024}
        onError={setError}
        onSubmit={(value) => void send(value)}
        footerStartRender={() => <ExecutionPolicy location="cloud" value={mode} onChange={setMode} disabled={busy} />}
        footerEndRender={() => (
          <ChatComposerControls
            {...choices}
            selectedModelId={provider?.id ?? null}
            onSelectModel={setModel}
            reasoningEffort={effort}
            onReasoningEffortChange={setEffort}
            disabled={busy}
          />
        )}
      />
    </div>
  );
}
