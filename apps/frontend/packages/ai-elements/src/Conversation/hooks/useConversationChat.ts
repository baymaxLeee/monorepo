import { Chat } from "@ai-sdk/react";
import { authFetch } from "@repo/api";
import {
  type ConversationDetail,
  cancelConversationAgentRun,
  getConversation,
  respondToConversationInteraction,
  selectConversationHistory,
} from "@repo/api/chat";
import { getErrorMessage } from "@repo/shared";
import { getToolName, isToolUIPart } from "ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  chatDataPartSchemas,
  chatMessageMetadataSchema,
  type ChatUIDataTypes,
  type ChatUIMessage,
} from "../lib/chat-message";
import { validateConversationMessages } from "../lib/conversation-messages";
import { PageToolSession, type ClientToolExecutor } from "../lib/page-tools";
import { nextSessionSettingsNotice } from "../lib/runtime-status";
import { createConversationTransport } from "../lib/transport";
import { useChatStore } from "../store/useChatStore";
import { type SubmitInteractionResponse, useInteractionResponseController } from "./useInteractionResponseController";

function isRunning(status: Chat<ChatUIMessage>["status"]) {
  return status === "streaming" || status === "submitted";
}

function startsLogicalTurn(body: BodyInit | null | undefined) {
  if (typeof body !== "string") return false;
  try {
    const request = JSON.parse(body) as { trigger?: string; message?: { role?: string } };
    return request.trigger === "regenerate-message" || request.message?.role === "user";
  } catch {
    return false;
  }
}

const QUOTA_FAILURE_MESSAGES = new Set([
  "你的本月 AI token 额度已用完，请联系管理员调整额度。",
  "当前可用 AI token 额度不足以预留本次请求。",
  "暂时无法获取 AI token 额度，请稍后重试。",
]);

type ChatSessionIssue = {
  kind: "connection" | "history" | "cancel" | "quota";
  message: string;
};

function issueFromStreamError(error: Error): ChatSessionIssue {
  return {
    kind: QUOTA_FAILURE_MESSAGES.has(error.message) ? "quota" : "connection",
    message: error.message,
  };
}

export function useConversationChat(id: string, executor?: ClientToolExecutor) {
  const page = useMemo(() => executor && new PageToolSession(executor), [id, executor]);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [resumeOnLoad, setResumeOnLoad] = useState(false);
  const [loading, setLoading] = useState(true);
  const [historyReady, setHistoryReady] = useState(false);
  const [historyMutationPending, setHistoryMutationPending] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [issue, setIssue] = useState<ChatSessionIssue | null>(null);
  const quotaIssueRef = useRef<ChatSessionIssue | null>(null);
  const [modelRetry, setModelRetry] = useState<ChatUIDataTypes["model-retry"] | null>(null);
  const [contextCompaction, setContextCompaction] = useState<ChatUIDataTypes["context-compaction"] | null>(null);
  const [contextUsage, setContextUsage] = useState<ChatUIDataTypes["context-usage"] | null>(null);
  const [sessionSettingsNotice, setSessionSettingsNotice] = useState<ChatUIDataTypes["session-settings"] | null>(null);
  const sessionSettingsNoticeRef = useRef<ChatUIDataTypes["session-settings"] | null>(null);
  const [streamProbe, setStreamProbe] = useState<{ runId: string | null; sequence: number } | null>(null);
  const streamProbeSequenceRef = useRef(0);
  const probeDelayRef = useRef(2000);
  const customTitleConversation = useRef<string | null>(null);
  useEffect(() => {
    customTitleConversation.current = detail?.has_custom_title ? detail.id : null;
  }, [detail?.id, detail?.has_custom_title]);
  const historyRevisionRef = useRef<number | undefined>(undefined);
  const connectedChatRef = useRef<Chat<ChatUIMessage> | null>(null);
  const historySelectionRef = useRef(0);
  const historySelectionPendingRef = useRef(false);
  const retryRequestPendingRef = useRef(false);
  const { setTraceRun, clearTraceRun, bumpTraceRefresh, applyConversationSummary } = useChatStore(
    useShallow((s) => ({
      setTraceRun: s.setTraceRun,
      clearTraceRun: s.clearTraceRun,
      bumpTraceRefresh: s.bumpTraceRefresh,
      applyConversationSummary: s.applyConversationSummary,
    })),
  );
  useEffect(() => {
    setModelRetry(null);
    setContextCompaction(null);
    setContextUsage(null);
    sessionSettingsNoticeRef.current = null;
    setSessionSettingsNotice(null);
    setStreamProbe(null);
    streamProbeSequenceRef.current = 0;
    probeDelayRef.current = 2000;
  }, [id]);
  const attachedStream = useMemo(() => ({ epoch: null as string | null }), [id]);
  const transport = useMemo(
    () =>
      createConversationTransport<ChatUIMessage>(id ?? "missing", {
        getExpectedRevision: () => historyRevisionRef.current,
        fetch: async (input, init) => {
          const response = await authFetch(input, init);
          const runId = response.headers.get("x-agent-run-id");
          const attemptEpoch = response.headers.get("x-agent-attempt-epoch");
          if (response.status === 200 && runId) attachedStream.epoch = attemptEpoch;
          if (runId && id) {
            setActiveRunId(runId);
            setTraceRun(id, runId);
          }
          const method = init?.method?.toUpperCase();
          if (method === "POST" && response.ok && startsLogicalTurn(init?.body)) {
            quotaIssueRef.current = null;
            setIssue(null);
            applyConversationSummary(id, { updatedAt: new Date().toISOString() });
          }
          const runState = response.headers.get("x-agent-run-state");
          if (method === "GET") {
            if (response.status === 204) {
              setStreamProbe({ runId, sequence: ++streamProbeSequenceRef.current });
            } else if (response.ok) {
              probeDelayRef.current = 2000;
              setStreamProbe(null);
              setIssue(null);
            }
          } else if (method === "POST" && response.status === 409 && runId) {
            if (runState === "active-detached" || runState === "settled") {
              setStreamProbe({
                runId: runState === "settled" ? null : runId,
                sequence: ++streamProbeSequenceRef.current,
              });
            }
          }
          return response;
        },
      }),
    [applyConversationSummary, attachedStream, id, setTraceRun],
  );

  const applyRuntimeTitle = useCallback(
    (conversationId: string, title: string) => {
      if (customTitleConversation.current === conversationId) return;
      setDetail((current) =>
        current?.id === conversationId && !current.has_custom_title && current.title !== title
          ? { ...current, title }
          : current,
      );
      applyConversationSummary(conversationId, { title });
    },
    [applyConversationSummary],
  );

  const chat: Chat<ChatUIMessage> = useMemo(
    () =>
      new Chat<ChatUIMessage>({
        id: id ?? "chat",
        transport: page?.transport(transport) ?? transport,
        messageMetadataSchema: chatMessageMetadataSchema,
        dataPartSchemas: chatDataPartSchemas,
        onError: (error) => {
          if (error.name !== "AbortError" && connectedChatRef.current === chat) {
            const nextIssue = issueFromStreamError(error);
            quotaIssueRef.current = nextIssue.kind === "quota" ? nextIssue : null;
            setIssue(nextIssue);
          }
        },
        onData: (dataPart) => {
          if (dataPart.type === "data-interaction-binding") {
            const binding = dataPart.data;
            setDetail((current) => {
              if (current?.id !== id) return current;
              const remaining = current.interaction_bindings.filter(
                (candidate) =>
                  candidate.source_session_id !== binding.sourceSessionId ||
                  candidate.interaction_id !== binding.interactionId ||
                  candidate.subject_revision !== binding.subjectRevision ||
                  candidate.idempotency_key !== binding.idempotencyKey,
              );
              if (binding.status === "settled") {
                return remaining.length === current.interaction_bindings.length
                  ? current
                  : { ...current, interaction_bindings: remaining };
              }
              return {
                ...current,
                interaction_bindings: [
                  ...remaining,
                  {
                    source_session_id: binding.sourceSessionId,
                    assistant_message_id: binding.assistantMessageId,
                    tool_call_id: binding.toolCallId,
                    interaction_id: binding.interactionId,
                    subject_revision: binding.subjectRevision,
                    idempotency_key: binding.idempotencyKey,
                    status: binding.status,
                    request: binding.request,
                    ...(binding.approvalOptions === undefined
                      ? {}
                      : {
                          approval_options: {
                            accept_option_id: binding.approvalOptions.acceptOptionId,
                            decline_option_id: binding.approvalOptions.declineOptionId,
                            ...(binding.approvalOptions.sessionOptionId === undefined
                              ? {}
                              : { session_option_id: binding.approvalOptions.sessionOptionId }),
                          },
                        }),
                  },
                ],
              };
            });
            return;
          }
          if (dataPart.type === "data-model-retry") {
            setModelRetry(dataPart.data.state === "recovered" ? null : dataPart.data);
            return;
          }
          if (dataPart.type === "data-context-compaction") {
            setContextCompaction(dataPart.data.state === "completed" ? null : dataPart.data);
            return;
          }
          if (dataPart.type === "data-context-usage") {
            setContextUsage(dataPart.data);
            return;
          }
          if (dataPart.type === "data-session-settings") {
            if (dataPart.data.effectiveAt === "next-step") {
              setDetail((current) =>
                current?.id === id
                  ? {
                      ...current,
                      provider_id: dataPart.data.providerId,
                      reasoning_effort: dataPart.data.reasoningEffort,
                      authorization_mode: dataPart.data.authorizationMode,
                    }
                  : current,
              );
            }
            const current = sessionSettingsNoticeRef.current;
            const next = nextSessionSettingsNotice(current, dataPart.data);
            sessionSettingsNoticeRef.current = next;
            setSessionSettingsNotice(next);
            return;
          }
          if (dataPart.type !== "data-conversation-title") {
            return;
          }
          const title = dataPart.data.title.trim();
          if (!title || !id) {
            return;
          }
          applyRuntimeTitle(id, title);
        },
        onFinish: ({ isDisconnect, isError, isAbort }) => {
          if (connectedChatRef.current !== chat) return;
          setModelRetry(null);
          setContextCompaction(null);
          bumpTraceRefresh();
          const streamedRevision = chat.messages.at(-1)?.metadata?.historyRevision;
          if (streamedRevision !== undefined)
            historyRevisionRef.current = Math.max(historyRevisionRef.current ?? 0, streamedRevision);
          if (!id) {
            return;
          }
          if (isAbort) return;
          if (isError || isDisconnect) {
            const snapshot = chat.messages;
            void getConversation(id, { skipErrorNotify: true })
              .then(async (next) => {
                // Keep partial output while its attempt can replay, or a POST is unclaimed.
                const pending = transport.getPendingRequest?.();
                const last = next.messages.at(-1);
                const failedTurn =
                  last?.role === "assistant" && last.status === "failed" && last.id === snapshot.at(-1)?.id;
                const terminal =
                  (isDisconnect || failedTurn) &&
                  !next.active_run_id &&
                  (!pending || next.revision !== pending.body.expected_revision)
                    ? await validateConversationMessages(next.messages)
                    : null;
                if (connectedChatRef.current !== chat || chat.messages !== snapshot || isRunning(chat.status)) return;
                if (next.revision < (historyRevisionRef.current ?? 0)) return;
                historyRevisionRef.current = next.revision;
                setActiveRunId(next.active_run_id);
                setDetail(next);
                if (terminal && isDisconnect) {
                  transport.clearPendingRequest?.();
                  chat.clearError();
                  setIssue({
                    kind: "connection",
                    message: "连接中断时任务已结束。已保留当前流式内容，请重新同步以加载完整结果。",
                  });
                } else if (terminal) {
                  chat.messages = terminal;
                  transport.clearPendingRequest?.();
                  chat.clearError();
                  setIssue(quotaIssueRef.current);
                }
                if (isDisconnect && next.active_run_id) {
                  setStreamProbe({ runId: next.active_run_id, sequence: ++streamProbeSequenceRef.current });
                }
              })
              .catch((error: unknown) => {
                if (connectedChatRef.current === chat && chat.messages === snapshot)
                  setIssue({ kind: "history", message: getErrorMessage(error) });
              });
            return;
          }
          transport.clearPendingRequest?.();
          setIssue(null);
          const finished = chat.messages;
          const finishedEpoch = attachedStream.epoch;
          void getConversation(id, { skipErrorNotify: true })
            .then(async (next) => {
              const messages = await validateConversationMessages(next.messages);
              if (connectedChatRef.current !== chat || chat.messages !== finished || isRunning(chat.status)) return;
              if (next.revision < (historyRevisionRef.current ?? 0)) {
                setIssue({ kind: "history", message: "已保存的会话版本落后于实时消息，请重新同步。" });
                return;
              }
              historyRevisionRef.current = next.revision;
              setHistoryReady(true);
              setActiveRunId(next.active_run_id);
              setDetail(next);
              // Successful streams already own the rendered messages. Refresh
              // admission/binding state without replaying their durable history.
              if (next.active_run_id && next.active_run_id !== finished.at(-1)?.id) {
                const inputIndex = messages.length - (messages.at(-1)?.id === next.active_run_id ? 2 : 1);
                const queuedInput = messages[inputIndex];
                if (queuedInput?.role === "user") chat.messages = [...finished, queuedInput];
                await chat.resumeStream();
              } else if (
                next.active_run_id &&
                finishedEpoch &&
                next.active_attempt_epoch &&
                BigInt(next.active_attempt_epoch) > BigInt(finishedEpoch)
              ) {
                await chat.resumeStream();
              }
            })
            .catch((error: unknown) => {
              if (connectedChatRef.current === chat && chat.messages === finished && !isRunning(chat.status))
                setIssue({ kind: "history", message: getErrorMessage(error, "消息保存状态未确认，请重新同步。") });
            });
        },
      }),
    [id, transport, page, applyRuntimeTitle, bumpTraceRefresh, attachedStream],
  );

  const bindings = useMemo(
    () =>
      (detail?.id === id && detail.interaction_bindings?.length ? detail.interaction_bindings : undefined)?.map(
        (binding) => ({
          sourceSessionId: binding.source_session_id,
          assistantMessageId: binding.assistant_message_id,
          toolCallId: binding.tool_call_id,
          interactionId: binding.interaction_id,
          subjectRevision: binding.subject_revision,
          idempotencyKey: binding.idempotency_key,
          status: binding.status,
          request: binding.request,
          approvalOptions: binding.approval_options && {
            acceptOptionId: binding.approval_options.accept_option_id,
            declineOptionId: binding.approval_options.decline_option_id,
            sessionOptionId: binding.approval_options.session_option_id,
          },
        }),
      ),
    [detail?.id, detail?.interaction_bindings, id],
  );

  const submitResponse = useCallback<SubmitInteractionResponse>(
    async (command) => {
      if (connectedChatRef.current !== chat) return false;
      const retireBinding = () =>
        setDetail((current) =>
          current?.id !== id
            ? current
            : {
                ...current,
                interaction_bindings: current.interaction_bindings.filter(
                  (binding) =>
                    binding.source_session_id !== command.sourceSessionId ||
                    binding.interaction_id !== command.interactionId ||
                    binding.subject_revision !== command.subjectRevision ||
                    binding.idempotency_key !== command.idempotencyKey,
                ),
              },
        );
      try {
        const response = await respondToConversationInteraction(id, command.interactionId, {
          source_session_id: command.sourceSessionId,
          subject_revision: command.subjectRevision,
          idempotency_key: command.idempotencyKey,
          value: command.value,
        });
        if (connectedChatRef.current !== chat) return false;
        retireBinding();
        if (response.outcome !== "applied" && response.outcome !== "refused") {
          setIssue({ kind: "history", message: `Runtime 未接受响应（${response.outcome}），请重新同步。` });
          return false;
        }
        if (!isRunning(chat.status)) await chat.resumeStream();
        return true;
      } catch (error) {
        if (connectedChatRef.current === chat) {
          if (error instanceof Error && "code" in error && error.code === "interaction_response_stale") retireBinding();
          setIssue({ kind: "connection", message: getErrorMessage(error) });
        }
        return false;
      }
    },
    [chat, id],
  );
  const interactionController = useInteractionResponseController({
    conversationId: id,
    bindings,
    submitInteractionResponse: submitResponse,
  });
  useEffect(() => {
    if (!page || !bindings) return;
    for (const binding of bindings) {
      const message = chat.messages.find((candidate) => candidate.id === binding.assistantMessageId);
      const part = message?.parts.find(
        (candidate) => isToolUIPart(candidate) && candidate.toolCallId === binding.toolCallId,
      );
      if (!part || !isToolUIPart(part) || part.state !== "input-available") continue;
      void page
        .respond(
          { toolCallId: part.toolCallId, toolName: getToolName(part), input: part.input },
          binding,
          interactionController,
        )
        .catch((error) => {
          if (connectedChatRef.current === chat) setIssue({ kind: "connection", message: getErrorMessage(error) });
        });
    }
  }, [bindings, chat, interactionController, page]);

  useEffect(() => {
    connectedChatRef.current = chat;
    return () => {
      page?.stop();
      connectedChatRef.current = null;
      void chat.stop();
    };
  }, [chat, page]);

  useEffect(() => {
    if (!id) {
      return;
    }
    let active = true;
    setLoading(true);
    setHistoryReady(false);
    setHistoryMutationPending(false);
    setActiveRunId(null);
    setDetail(null);
    quotaIssueRef.current = null;
    setIssue(null);
    setModelRetry(null);
    sessionSettingsNoticeRef.current = null;
    setSessionSettingsNotice(null);
    historyRevisionRef.current = undefined;
    historySelectionRef.current++;
    historySelectionPendingRef.current = false;
    retryRequestPendingRef.current = false;
    clearTraceRun();
    getConversation(id, { skipErrorNotify: true })
      .then(async (next) => {
        const messages = await validateConversationMessages(next.messages);
        if (!active) {
          return;
        }
        setResumeOnLoad(Boolean(next.active_run_id));
        setDetail(next);
        setActiveRunId(next.active_run_id);
        historyRevisionRef.current = next.revision;
        setHistoryReady(true);
        chat.messages = messages;
        const latestRunId = next.active_run_id ?? next.latest_run_id;
        if (latestRunId) {
          setTraceRun(id, latestRunId);
        }
      })
      .catch((error: unknown) => {
        if (active) setIssue({ kind: "history", message: getErrorMessage(error) });
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [id, chat, clearTraceRun, setTraceRun]);

  const refresh = useCallback(async () => {
    const snapshot = chat.messages;
    const next = await getConversation(id, { skipErrorNotify: true });
    const messages = await validateConversationMessages(next.messages);
    if (connectedChatRef.current !== chat || chat.messages !== snapshot || isRunning(chat.status)) return;
    if (next.revision < (historyRevisionRef.current ?? 0)) return;
    historyRevisionRef.current = next.revision;
    setHistoryReady(true);
    setActiveRunId(next.active_run_id);
    setDetail(next);
    const pending = transport.getPendingRequest?.();
    // An unchanged revision proves the POST was never claimed. Keep its exact
    // local input for the explicit retry action, including edit/regenerate IDs.
    if (pending && next.revision === pending.body.expected_revision) return;
    if (next.active_run_id) {
      if (!pending) {
        chat.messages = messages;
        chat.clearError();
        setIssue(null);
      }
      return;
    }
    chat.messages = messages;
    transport.clearPendingRequest?.();
    chat.clearError();
    setIssue(null);
  }, [chat, id, transport]);
  useEffect(() => {
    if (!streamProbe) return;
    if (isRunning(chat.status)) {
      return chat["~registerStatusCallback"](() => {
        if (!isRunning(chat.status)) setStreamProbe((current) => (current === streamProbe ? { ...current } : current));
      });
    }
    if (!streamProbe.runId) {
      setStreamProbe(null);
      probeDelayRef.current = 2000;
      void refresh().catch((error: unknown) => {
        if (connectedChatRef.current === chat)
          setIssue({ kind: "connection", message: getErrorMessage(error, "任务状态同步失败，请重试。") });
      });
      return;
    }
    const timer = setTimeout(() => {
      if (connectedChatRef.current === chat && !isRunning(chat.status)) {
        probeDelayRef.current = Math.min(probeDelayRef.current * 2, 30_000);
        void chat.resumeStream().catch((error: unknown) => {
          if (connectedChatRef.current === chat)
            setIssue({ kind: "connection", message: getErrorMessage(error, "任务恢复失败，请重试。") });
        });
      }
    }, probeDelayRef.current);
    return () => clearTimeout(timer);
  }, [chat, refresh, streamProbe]);

  const recover = useCallback(async () => {
    try {
      const probeSequence = streamProbeSequenceRef.current;
      await chat.resumeStream();
      // Custom transports and older hosts may not report stream state headers.
      // Explicit user recovery retains one authoritative fallback read.
      if (streamProbeSequenceRef.current === probeSequence && !isRunning(chat.status)) await refresh();
    } catch (error) {
      if (connectedChatRef.current === chat) setIssue({ kind: "connection", message: getErrorMessage(error) });
    }
  }, [chat, refresh]);

  const canStartHistoryMutation = useCallback(
    () =>
      connectedChatRef.current === chat &&
      historyRevisionRef.current !== undefined &&
      !historySelectionPendingRef.current &&
      !retryRequestPendingRef.current &&
      !isRunning(chat.status),
    [chat],
  );

  const retryRequest = useCallback(async () => {
    const pending = transport.getPendingRequest?.();
    if (!pending || !canStartHistoryMutation()) return;
    retryRequestPendingRef.current = true;
    setHistoryMutationPending(true);
    try {
      const next = await getConversation(id, { skipErrorNotify: true });
      if (connectedChatRef.current !== chat) return;
      if (next.active_run_id || next.revision !== pending.body.expected_revision) {
        await recover();
        return;
      }
      chat.messages = pending.messages;
      transport.prepareRetry();
      setIssue(null);
      await chat.sendMessage();
    } catch (error) {
      if (connectedChatRef.current === chat) setIssue({ kind: "connection", message: getErrorMessage(error) });
    } finally {
      if (connectedChatRef.current === chat) {
        retryRequestPendingRef.current = false;
        setHistoryMutationPending(historySelectionPendingRef.current);
      }
    }
  }, [canStartHistoryMutation, chat, id, recover, transport]);

  const stopRun = useCallback(async () => {
    page?.stop();
    await chat.stop();
    try {
      const authoritative = await getConversation(id, { skipErrorNotify: true });
      const runId =
        authoritative.active_run_id ??
        chat.messages.at(-1)?.metadata?.runId ??
        detail?.active_run_id ??
        useChatStore.getState().traceRunId;
      if (runId) {
        const result = await cancelConversationAgentRun(id, runId, { skipErrorNotify: true });
        if (result?.status === "running" || result?.status === "cancel_requested")
          throw new Error("停止请求已提交，服务端尚未确认结束。请重试确认。");
      }
      await refresh();
    } catch (error) {
      if (connectedChatRef.current === chat)
        setIssue({ kind: "cancel", message: getErrorMessage(error, "停止未确认，请重试。") });
    }
  }, [id, detail?.active_run_id, chat, refresh, page]);

  const selectHistory = useCallback(
    async (leafMessageId: string) => {
      const expectedRevision = historyRevisionRef.current;
      if (!id || expectedRevision === undefined || !canStartHistoryMutation()) {
        throw new Error("当前无法切换消息候选");
      }
      const selection = ++historySelectionRef.current;
      const snapshot = chat.messages;
      historySelectionPendingRef.current = true;
      setHistoryMutationPending(true);
      try {
        const next = await selectConversationHistory(id, {
          leaf_message_id: leafMessageId,
          expected_revision: expectedRevision,
        });
        const messages = await validateConversationMessages(next.messages);
        if (
          connectedChatRef.current !== chat ||
          historySelectionRef.current !== selection ||
          historyRevisionRef.current !== expectedRevision ||
          chat.messages !== snapshot ||
          isRunning(chat.status)
        ) {
          return;
        }
        historyRevisionRef.current = next.revision;
        setHistoryReady(true);
        setDetail(next);
        chat.messages = messages;
      } finally {
        if (connectedChatRef.current === chat && historySelectionRef.current === selection) {
          historySelectionPendingRef.current = false;
          setHistoryMutationPending(retryRequestPendingRef.current);
        }
      }
    },
    [canStartHistoryMutation, chat, id],
  );

  return {
    chat,
    interactionController,
    submitInteractionResponse: submitResponse,
    resumeOnLoad,
    detail,
    loading,
    historyReady,
    historyMutationPending,
    activeRunId,
    issue,
    modelRetry,
    contextCompaction,
    contextUsage,
    sessionSettingsNotice,
    canRetry: transport.getPendingRequest?.() != null && !retryRequestPendingRef.current,
    canStartHistoryMutation,
    recover,
    retryRequest,
    stopRun,
    selectHistory,
  };
}
