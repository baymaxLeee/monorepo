import { Chat, useChat } from "@ai-sdk/react";
import {
  chatDataPartSchemas,
  chatMessageMetadataSchema,
  updateInteractionBindings,
  validateChatMessages,
  ChatRuntimeStatus,
  createMCPAppContext,
  ChatPrompt,
  ConversationSessionView,
  PageToolSession,
  modelRetryStatusText,
  nextSessionSettingsNotice,
  type InteractionPresentationBinding,
  type SubmitInteractionResponse,
  type ClientToolExecutor,
  type PreparePageContext,
  type ChatUIDataTypes,
  type ChatUIMessage,
  useInteractionResponseController,
} from "@repo/ai-elements/conversation";
import type { ChatTranscriptHandle } from "@repo/ai-elements/conversation/components/ChatTranscript";
import { useRunInputSubmission } from "@repo/ai-elements/conversation/hooks/useRunInputSubmission";
import { useChatStore } from "@repo/ai-elements/conversation/store/useChatStore";
import type { PromptInputRef, PromptInputValue } from "@repo/ai-elements/prompt-input";
import { listProviders, type ModelProvider } from "@repo/api/ai-gateway";
import { getLocalInferenceConfig, type GetLocalInferenceConfig200 } from "@repo/api/chat";
import type { DesktopBridge, LocalSessionSnapshot } from "@repo/runtime/desktop";
import { getErrorMessage, randomId } from "@repo/shared";
import { getToolName, isToolUIPart } from "ai";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { selectLocalArtifact, useLocalArtifact } from "../../stores/useLocalArtifact";
import { localSessionState } from "./local-session-state";
import { localPromptMessageParts, localUIMessageParts } from "./local-user-message";
import { LocalComposerEndControls, LocalComposerStartControls } from "./LocalComposerControls";
import type { LocalChatSnapshot, LocalChatTransport } from "./transport";

type LocalSettings = Pick<LocalSessionSnapshot, "providerId" | "reasoningEffort" | "authorizationMode">;

function LocalPageResponses({
  chat,
  bindings,
  page,
  controller,
  setError,
}: {
  chat: Chat<ChatUIMessage>;
  bindings: readonly InteractionPresentationBinding[];
  page: PageToolSession;
  controller: ReturnType<typeof useInteractionResponseController>;
  setError: (error: string) => void;
}) {
  const { messages } = useChat({ chat });
  useEffect(() => {
    for (const binding of bindings) {
      const message = messages.find((entry) => entry.id === binding.assistantMessageId);
      const part = message?.parts.filter(isToolUIPart).find((part) => part.toolCallId === binding.toolCallId);
      if (part?.state !== "input-available") continue;
      void page
        .respond({ toolName: getToolName(part), toolCallId: part.toolCallId, input: part.input }, binding, controller)
        .catch((cause) => setError(getErrorMessage(cause)));
    }
  }, [bindings, controller, messages, page, setError]);
  return null;
}

export function LocalSession({
  bridge,
  initial,
  headerAction,
  transport,
  clientToolExecutor,
  preparePageContext,
  onOpenFork,
}: {
  bridge: DesktopBridge;
  initial: LocalChatSnapshot;
  headerAction?: ReactNode;
  transport: LocalChatTransport;
  clientToolExecutor?: ClientToolExecutor;
  preparePageContext?: PreparePageContext;
  onOpenFork?: (id: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [modelRetry, setModelRetry] = useState<ChatUIDataTypes["model-retry"] | null>(null);
  const [contextCompaction, setContextCompaction] = useState<ChatUIDataTypes["context-compaction"] | null>(null);
  const [sessionSettingsNotice, setSessionSettingsNotice] = useState<ChatUIDataTypes["session-settings"] | null>(null);
  const sessionSettingsNoticeRef = useRef<ChatUIDataTypes["session-settings"] | null>(null);
  const [inferenceConfig, setInferenceConfig] = useState<GetLocalInferenceConfig200 | null>(null);
  const [models, setModels] = useState<ModelProvider[]>([]);
  const appContext = useMemo(
    () =>
      createMCPAppContext(async (callId, _pluginId, name, args, signal) => {
        signal.throwIfAborted();
        const requestId = randomId();
        const cancel = () => {
          void bridge.cancelAppCall(initial.id, requestId).catch(() => undefined);
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          return await bridge.callAppTool(initial.id, requestId, callId, name, args);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      }),
    [bridge, initial.id],
  );
  const promptRef = useRef<PromptInputRef>(null);
  const pendingPrompt = useRef<PromptInputValue | null>(null);
  const [page] = useState(() => clientToolExecutor && new PageToolSession(clientToolExecutor));
  const [history, setHistory] = useState(() => ({ branches: initial.branches, historyCursor: initial.historyCursor }));
  const [state, setState] = useState(() => localSessionState(initial));
  const settingsAppliedRef = useRef<LocalSettings>({
    providerId: initial.providerId,
    reasoningEffort: initial.reasoningEffort,
    authorizationMode: initial.authorizationMode,
  });
  const settingsDesiredRef = useRef<LocalSettings>({ ...settingsAppliedRef.current });
  const settingsWriteRef = useRef<Promise<void>>(Promise.resolve());
  const settingsQueuedRef = useRef(0);
  const settingsRevisionRef = useRef(-1n);
  const submitNativeInteraction = useCallback<SubmitInteractionResponse>(
    async (command) => {
      await bridge.submitInteractionResponse(
        initial.id,
        command as Parameters<DesktopBridge["submitInteractionResponse"]>[1],
      );
    },
    [bridge, initial.id],
  );
  const [bindings, setBindings] = useState<readonly InteractionPresentationBinding[]>(initial.interactionBindings);
  const interactionController = useInteractionResponseController({
    conversationId: initial.id,
    bindings,
    submitInteractionResponse: submitNativeInteraction,
  });
  const [chat] = useState<Chat<ChatUIMessage>>(
    () =>
      new Chat<ChatUIMessage>({
        id: initial.id,
        messages: initial.messages,
        messageMetadataSchema: chatMessageMetadataSchema,
        transport: page?.transport(transport) ?? transport,
        generateId: randomId,
        dataPartSchemas: chatDataPartSchemas,
        onData: (part) => {
          if (part.type === "data-interaction-binding") {
            setBindings((current) => updateInteractionBindings(current, part.data));
            return;
          }
          if (part.type === "data-model-retry") {
            setModelRetry(part.data.state === "recovered" ? null : part.data);
            return;
          }
          if (part.type === "data-context-compaction")
            setContextCompaction(part.data.state === "completed" ? null : part.data);
          if (part.type === "data-session-settings") {
            const revision = BigInt(part.data.settingsRevision);
            if (revision < settingsRevisionRef.current) return;
            settingsRevisionRef.current = revision;
            const incoming: LocalSettings = {
              providerId: part.data.providerId,
              reasoningEffort: part.data.reasoningEffort,
              authorizationMode: part.data.authorizationMode,
            };
            settingsAppliedRef.current = incoming;
            if (settingsQueuedRef.current === 0) settingsDesiredRef.current = incoming;
            if (part.data.effectiveAt === "next-step") {
              if (settingsQueuedRef.current === 0) setState((current) => ({ ...current, ...incoming }));
            }
            const current = sessionSettingsNoticeRef.current;
            const next = nextSessionSettingsNotice(current, part.data);
            sessionSettingsNoticeRef.current = next;
            setSessionSettingsNotice(next);
            return;
          }
          if (
            part.type === "data-context-usage" &&
            part.data.contextWindow !== null &&
            part.data.autoCompactAt !== null
          ) {
            const contextUsage: NonNullable<LocalSessionSnapshot["contextUsage"]> = {
              ...part.data,
              contextWindow: part.data.contextWindow,
              autoCompactAt: part.data.autoCompactAt,
            };
            setState((current) => ({ ...current, contextUsage }));
          }
        },
        onError: (cause) => {
          const pending = pendingPrompt.current;
          pendingPrompt.current = null;
          if (pending) promptRef.current?.setValue(pending);
          setError(getErrorMessage(cause));
        },
      }),
  );
  const [status, setStatus] = useState(chat.status);
  const scrollRef = useRef<ChatTranscriptHandle>(null);

  useEffect(() => {
    const controller = new AbortController();
    void listProviders({ signal: controller.signal, skipErrorNotify: true })
      .then((providers) => {
        if (!controller.signal.aborted) {
          setModels(providers.filter((provider) => provider.provider_kind === "chat" && provider.is_enabled));
        }
      })
      .catch(() => setModels([]));
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getLocalInferenceConfig(
      { provider_id: state.providerId, reasoning_effort: state.reasoningEffort },
      { signal: controller.signal, skipErrorNotify: true },
    )
      .then((config) => {
        if (!controller.signal.aborted) setInferenceConfig(config);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [state.providerId, state.reasoningEffort]);

  useEffect(() => {
    const applySession = (sessionSnapshot: Parameters<typeof localSessionState>[0]) => {
      if (
        sessionSnapshot.status === "cancelled" ||
        sessionSnapshot.status === "error" ||
        sessionSnapshot.status === "interrupted"
      )
        page?.stop();
      setState(localSessionState(sessionSnapshot));
      if (sessionSnapshot.status !== "running") {
        setModelRetry(null);
        setContextCompaction(null);
      }
    };
    const off = bridge.subscribe((event) => {
      if (event.type === "runtime-error") setError(event.message);
      if (event.type === "runtime-ready") {
        setError(null);
        void transport
          .load()
          .then(async (sessionSnapshot) => {
            chat.messages = sessionSnapshot.messages;
            setBindings(sessionSnapshot.interactionBindings);
            setHistory({ branches: sessionSnapshot.branches, historyCursor: sessionSnapshot.historyCursor });
            applySession(sessionSnapshot);
            await chat.resumeStream();
          })
          .catch((cause) => setError(getErrorMessage(cause)));
      }
      if (event.type === "session-updated" && event.sessionSnapshot.id === initial.id) {
        applySession(event.sessionSnapshot);
      }
    });
    return () => {
      page?.stop();
      off();
      transport.dispose();
      void chat.stop();
    };
  }, [bridge, chat, initial.id, transport, page]);

  const resolveWorkspaceImage = useCallback(
    async (path: string) => {
      const file = await bridge.readFile(initial.id, path);
      return file.kind === "binary" && file.mediaType.startsWith("image/") ? file.previewUrl : undefined;
    },
    [bridge, initial.id],
  );
  const openWorkspaceFile = useCallback(
    (path: string) => {
      if (/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/iu.test(path)) {
        useChatStore
          .getState()
          .openImagePreview(initial.id, [{ workspacePath: path, filename: path.split(/[\\/]/u).at(-1) }], 0);
      } else {
        void selectLocalArtifact({ sessionId: initial.id, path });
      }
    },
    [initial.id],
  );
  useEffect(
    () => () => {
      if (useLocalArtifact.getState().selected?.sessionId === initial.id) useLocalArtifact.setState({ selected: null });
    },
    [initial.id],
  );

  const busy = state.status === "running" || status === "streaming" || status === "submitted";
  const updateSettings = useCallback(
    (patch: Partial<LocalSettings>) => {
      const desired = { ...settingsDesiredRef.current, ...patch };
      settingsDesiredRef.current = desired;
      settingsQueuedRef.current += 1;
      setError(null);
      setState((current) => ({ ...current, ...desired }));
      const write = settingsWriteRef.current.then(async () => {
        const target = settingsDesiredRef.current;
        let applied = settingsAppliedRef.current;
        try {
          if (applied.providerId !== target.providerId || applied.reasoningEffort !== target.reasoningEffort) {
            await bridge.setModelBinding(initial.id, target.providerId, target.reasoningEffort);
            applied = {
              ...settingsAppliedRef.current,
              providerId: target.providerId,
              reasoningEffort: target.reasoningEffort,
            };
            settingsAppliedRef.current = applied;
          }
          if (applied.authorizationMode !== target.authorizationMode) {
            await bridge.setAuthorizationMode(initial.id, target.authorizationMode);
            settingsAppliedRef.current = {
              ...settingsAppliedRef.current,
              authorizationMode: target.authorizationMode,
            };
          }
        } catch (cause) {
          if (target === settingsDesiredRef.current) {
            setState((current) => ({ ...current, ...settingsAppliedRef.current }));
            setError(getErrorMessage(cause));
          }
        } finally {
          settingsQueuedRef.current -= 1;
        }
      });
      settingsWriteRef.current = write.catch(() => undefined);
    },
    [bridge, initial.id],
  );
  const submitDraft = useRunInputSubmission();
  const submit = useCallback(
    async (value: PromptInputValue) => {
      if (!value.text.trim() && value.tokens.length === 0) return;
      setError(null);
      setModelRetry(null);
      chat.clearError();
      if (busy || state.status === "waiting") {
        if (!state.turnId) {
          setError("当前轮次缺少标识，请刷新后重试");
          return;
        }
        const turnId = state.turnId;
        try {
          await submitDraft(JSON.stringify([initial.id, turnId, value.text]), async (messageId) => {
            const parts = await localPromptMessageParts(value, (file) => bridge.referenceFile(initial.id, file));
            await bridge.submitRunInput(initial.id, turnId, localUIMessageParts(parts), messageId, "follow-up");
          });
          if (promptRef.current?.getValue().text === value.text) promptRef.current.clear();
        } catch (cause) {
          setError(getErrorMessage(cause));
        }
        return;
      }
      setContextCompaction(null);
      pendingPrompt.current = value;
      promptRef.current?.clear();
      try {
        const parts = await localPromptMessageParts(value, (file) => bridge.referenceFile(initial.id, file));
        const context = appContext.prepare(preparePageContext);
        if (context) parts.push({ type: "text", text: context.text });
        scrollRef.current?.scrollToEnd();
        await chat.sendMessage({ parts });
        if (chat.status !== "error") context?.acknowledge();
        pendingPrompt.current = null;
      } catch (cause) {
        const pending = pendingPrompt.current;
        pendingPrompt.current = null;
        if (pending) promptRef.current?.setValue(pending);
        setError(getErrorMessage(cause));
      }
    },
    [appContext, bridge, busy, chat, initial.id, preparePageContext, state.status, state.turnId, submitDraft],
  );

  async function changeHistory(action: Parameters<DesktopBridge["changeHistory"]>[2]) {
    const leaf = chat.messages.at(-1)?.id;
    if (!leaf || busy || state.status === "waiting") throw new Error("当前无法修改会话历史");
    await bridge.changeHistory(initial.id, leaf, action, page ? { uiAgent: "ui-sdk" } : {});
    const snapshot = await transport.load();
    chat.messages = snapshot.messages;
    setBindings(snapshot.interactionBindings);
    setHistory({ branches: snapshot.branches, historyCursor: snapshot.historyCursor });
    setState(localSessionState(snapshot));
    if (action.type !== "select") await chat.resumeStream();
  }
  const verifyFeedbackReply = useCallback(
    (id: string) => bridge.getFeedbackTarget(initial.id, id),
    [bridge, initial.id],
  );
  const readHistory = useCallback(
    async (cursor: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      const page = await bridge.getSession(initial.id, cursor);
      signal.throwIfAborted();
      return {
        messages: await validateChatMessages(page.messages),
        branches: page.branches,
        historyCursor: page.historyCursor,
      };
    },
    [bridge, initial.id],
  );
  return (
    <>
      {page && bindings.some((binding) => binding.status === "open") && (
        <LocalPageResponses
          chat={chat}
          bindings={bindings}
          page={page}
          controller={interactionController}
          setError={setError}
        />
      )}
      <ConversationSessionView
        host={{
          kind: "local",
          bridge,
          submitInteractionResponse: submitNativeInteraction,
        }}
        verifyFeedbackReply={verifyFeedbackReply}
        promptRef={promptRef}
        appContext={appContext}
        headerAction={headerAction}
        title={state.title}
        chat={chat}
        resume
        scrollRef={scrollRef}
        onStatusChange={setStatus}
        runActive={state.status === "running"}
        conversationId={initial.id}
        loading={false}
        branches={history.branches}
        historyCursor={history.historyCursor}
        readHistory={readHistory}
        onFork={onOpenFork ? async (target) => onOpenFork(await bridge.forkSession(initial.id, target)) : undefined}
        onEditMessage={(target, parts) => changeHistory({ type: "edit", target, parts: localUIMessageParts(parts) })}
        onRegenerate={(target) => changeHistory({ type: "regenerate", target })}
        onSelectBranch={(target) => changeHistory({ type: "select", target })}
        interactionController={interactionController}
        resolveWorkspaceImage={resolveWorkspaceImage}
        onOpenWorkspaceFile={openWorkspaceFile}
        workspaceRoot={initial.workspace}
        pendingInputs={state.pendingInputs.flatMap((input) =>
          input.turnId === state.turnId && (input.state === "accepted" || input.state === "not_delivered")
            ? [{ id: input.id, text: input.text, mode: input.mode, state: input.state }]
            : [],
        )}
        issue={
          error || state.error ? (
            <p role="alert" className="mx-auto w-full max-w-3xl px-4 text-sm text-destructive">
              {error ?? state.error}
            </p>
          ) : modelRetry ? (
            <p
              role={modelRetry.state === "retrying" ? "status" : "alert"}
              className="mx-auto w-full max-w-3xl px-4 text-sm text-muted-foreground"
            >
              {modelRetryStatusText(modelRetry)}
            </p>
          ) : contextCompaction || sessionSettingsNotice ? (
            <ChatRuntimeStatus contextCompaction={contextCompaction} settingsPending={sessionSettingsNotice !== null} />
          ) : null
        }
        composer={(activePlan) => (
          <ChatPrompt
            ref={promptRef}
            activePlan={activePlan}
            placeholder={busy || state.status === "waiting" ? "补充当前任务…" : "发送消息或创建任务…"}
            loading={busy || state.status === "waiting"}
            submitWhileLoading={busy || state.status === "waiting"}
            maxFiles={8}
            maxFileSize={10 * 1024 * 1024}
            onError={setError}
            onStop={() => {
              page?.stop();
              void bridge.stop(initial.id).catch((cause) => setError(getErrorMessage(cause)));
            }}
            onSubmit={(value) => void submit(value)}
            footerStartRender={() => (
              <LocalComposerStartControls
                state={state}
                busy={busy}
                onAuthorizationModeChange={(authorizationMode) => updateSettings({ authorizationMode })}
              />
            )}
            footerEndRender={() => (
              <LocalComposerEndControls
                models={models}
                fallbackModel={{
                  id: state.providerId,
                  model: inferenceConfig?.model ?? "推理模型",
                }}
                state={state}
                onModelChange={(providerId) => updateSettings({ providerId })}
                onReasoningChange={(reasoningEffort) => updateSettings({ reasoningEffort })}
              />
            )}
          />
        )}
      />
    </>
  );
}
