import { prepareCloudConversationRequest } from "@repo/ai-elements/conversation";
import { ChatComposerControls } from "@repo/ai-elements/conversation/components/ChatComposerControls";
import { ChatPromptInput } from "@repo/ai-elements/conversation/components/ChatPromptInput";
import { ExecutionPolicy, type AuthorizationMode } from "@repo/ai-elements/conversation/components/ExecutionPolicy";
import { useChatModels } from "@repo/ai-elements/conversation/hooks/useChatModels";
import type { PromptInputValue } from "@repo/ai-elements/prompt-input";
import { createConversation, type ReasoningEffort } from "@repo/api/chat";
import { getErrorMessage, randomId } from "@repo/shared";
import { getDesktopBridge } from "@repo/shared/desktop";
import { useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { useDesktopInfo } from "../../hooks/localHistoryQueries";
import { useConversationLocation } from "../../hooks/useConversationLocation";
import { chatProduct } from "../../product";
import { localPromptMessageParts, localUIMessageParts } from "../local/local-user-message";
import { DesktopNewConversationPrompt } from "./DesktopNewConversationPrompt";
import { localProjectLabel, NewConversationHero } from "./NewConversationHero";
import { useDesktopProjects } from "./useDesktopProjects";

export function ConversationListPage() {
  const bridge = getDesktopBridge();
  const navigate = useNavigate();
  const [, setParams] = useSearchParams();
  const location = useConversationLocation();
  const setLocation = (next: "cloud" | "local") =>
    setParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === "local") params.set("location", next);
        else params.delete("location");
        return params;
      },
      { replace: true },
    );
  const [authorizationByLocation, setAuthorizationByLocation] = useState<Record<typeof location, AuthorizationMode>>({
    cloud: "ask-for-approval",
    local: "ask-for-approval",
  });
  const authorizationMode = authorizationByLocation[location];
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const cloudDraft = useRef<{ settings: string; requestId: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modelChoices = useChatModels();
  const { models } = modelChoices;
  const [chosenModelId, setChosenModelId] = useState<string | null>(null);
  const selectedModelId =
    models.find((model) => model.id === chosenModelId)?.id ??
    models.find((model) => model.is_default)?.id ??
    models[0]?.id ??
    null;
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("medium");
  const info = useDesktopInfo(bridge);
  const localAvailable = info.isError ? false : info.data?.localAvailable;
  const { projects, project, setProject, selectingProject, createProject, projectError } = useDesktopProjects(
    localAvailable ? bridge : null,
    setError,
  );
  const message = error ?? (location === "local" ? (info.error ? getErrorMessage(info.error) : projectError) : null);

  async function submit(value: PromptInputValue) {
    if (pending.current || (!value.text.trim() && value.tokens.length === 0)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!selectedModelId) throw new Error("请选择推理模型");
      if (location === "local") {
        if (!bridge) throw new Error("本地会话需要桌面应用");
        if (localAvailable !== true) throw new Error("本地执行环境不可用");
        if (!project) throw new Error("请先选择项目");
        const sessionSnapshot = await bridge.createSession(
          project,
          selectedModelId,
          reasoningEffort,
          authorizationMode,
          [],
        );
        try {
          const parts = await localPromptMessageParts(value, (file) => bridge.referenceFile(sessionSnapshot.id, file));
          await bridge.send(sessionSnapshot.id, localUIMessageParts(parts), randomId());
        } catch (cause) {
          await bridge.discardEmpty(sessionSnapshot.id).catch(() => {});
          throw cause;
        }
        void navigate(`/platform/chat/local/${sessionSnapshot.id}`);
        return;
      }
      const settings = JSON.stringify([selectedModelId, reasoningEffort, authorizationMode]);
      if (cloudDraft.current?.settings !== settings) cloudDraft.current = { settings, requestId: randomId() };
      const conversation = await createConversation({
        request_id: cloudDraft.current.requestId,
        provider_id: selectedModelId,
        reasoning_effort: reasoningEffort,
        authorization_mode: authorizationMode,
      });
      const parts = await prepareCloudConversationRequest({
        host: chatProduct,
        conversationId: conversation.id,
        value,
      });
      cloudDraft.current = null;
      void navigate(`/platform/chat/conversations/${conversation.id}`, {
        state: { refreshConversationHistory: true, externalRequest: { id: randomId(), parts } },
      });
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const footerControls = {
    footerStartRender: () => (
      <ExecutionPolicy
        key={location}
        location={location}
        value={authorizationMode}
        onChange={(mode) => setAuthorizationByLocation((current) => ({ ...current, [location]: mode }))}
        disabled={busy}
      />
    ),
    footerEndRender: () => (
      <ChatComposerControls
        {...modelChoices}
        selectedModelId={selectedModelId}
        onSelectModel={setChosenModelId}
        reasoningEffort={reasoningEffort}
        onReasoningEffortChange={setReasoningEffort}
        disabled={busy}
      />
    ),
  };

  if (location === "local" && !bridge) {
    return (
      <p role="alert" className="mx-auto w-full max-w-3xl px-4 text-sm text-destructive">
        本地会话需要桌面应用
      </p>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <NewConversationHero
        desktop={Boolean(bridge)}
        target={location === "local" ? localProjectLabel(project) : "云端"}
      />
      {message ? (
        <p role="alert" className="mx-auto w-full max-w-3xl px-4 text-sm text-destructive">
          {message}
        </p>
      ) : null}
      {bridge ? (
        <DesktopNewConversationPrompt
          autoFocus
          placeholder="随心输入"
          loading={busy}
          disabled={false}
          maxFiles={8}
          maxFileSize={10 * 1024 * 1024}
          onError={setError}
          onSubmit={(value) => void submit(value)}
          location={location}
          onLocationChange={setLocation}
          localAvailable={localAvailable !== false}
          projects={projects}
          project={project}
          onProjectChange={setProject}
          onCreateProject={() => void createProject()}
          selectingProject={selectingProject}
          contextDisabled={busy}
          {...footerControls}
        />
      ) : (
        <ChatPromptInput
          autoFocus
          placeholder="发送消息或创建任务…"
          loading={busy}
          disabled={false}
          maxFiles={8}
          maxFileSize={10 * 1024 * 1024}
          onError={setError}
          onSubmit={(value) => void submit(value)}
          {...footerControls}
        />
      )}
    </div>
  );
}
