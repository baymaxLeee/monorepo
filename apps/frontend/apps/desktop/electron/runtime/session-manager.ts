import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, realpath, rm, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import type { LanguageModelV4Middleware } from "@ai-sdk/provider";
import {
  ActiveStreamProjection,
  toAgentUIMessageStream,
  fileDataChunks,
  RuntimeTurn,
  startTurnTimer,
  approvalRequestIdentity,
  findAppCallback,
  callMcpAppTool,
  type TurnScope,
  resolveContextWindow,
  appendWorkspaceChangeEvent,
  buildInstructionPlan,
  projectRuntimeContext,
  estimateSessionContext,
  finalizeSessionContext,
  rebaseSessionContextSnapshot,
  type ContextEstimate,
  PluginManager,
  type AgentPluginContext,
  type PluginActivation,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  finalizeInterruptedMessages,
  hasPendingToolApprovals,
  type RuntimeTurnSettings,
  SessionServices,
  continuedSkillName,
  type WebSearchInput,
  type WebSearchOutput,
  ToolOrchestrator,
  createPortableToolRegistry,
  createMediaToolManifests,
  buildAgentToolRouter,
  ExecPolicy,
  compilePermissionProfile,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  EMPTY_RUNTIME_TOKEN_USAGE,
  runtimeTokenUsage,
  restoreToolLoadout,
  createModelStreamRetryPolicy,
  createModelApprovalReviewer,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  toolOutcomeSchema,
  askUserInputSchema,
  askUserResponseSchema,
  uiAgentClientToolSchemas,
} from "@repo/agent-runtime";
import {
  consumeStream,
  createUIMessageStream,
  getToolName,
  isToolUIPart,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import type { ZodType } from "zod";

import type {
  DesktopBridge,
  DesktopEvent,
  LocalAuthorizationMode,
  LocalClientCapabilities,
  LocalPendingInput,
  LocalPluginActivation,
  LocalStream,
  LocalThread,
  LocalUserMessagePart,
} from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { localUserMessagePreview } from "../local-user-message";
import { attachmentDirectory, selectedWorkspacePath, storeAttachment } from "./attachments";
import { localExecutionTools } from "./execution-tools";
import { LocalJournal, localRuntimeDigest } from "./journal";
import { resolveDesktopPlugins } from "./local-plugins";
import {
  persistRemoteMedia,
  resolveLocalMediaReferences,
  type RemoteMediaRequest,
  type RemoteMediaResult,
} from "./media-tools";
import { relayModel, type RelayCall } from "./relay-model";
import { LocalTurnInputs } from "./turn-inputs";
import { LocalWorkspaces } from "./workspace";

export interface DesktopSessionOptions {
  directory: string;
  controlDirectories: string[];
  supervisor: string;
  executable: string;
  fileWorker: string;
  config(providerId: string, reasoningEffort: ReasoningEffort, signal: AbortSignal): Promise<InferenceConfig>;
  resolvePlugins(activations: readonly PluginActivation[], signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot>;
  webSearch(input: WebSearchInput, signal?: AbortSignal): Promise<WebSearchOutput>;
  media(input: RemoteMediaRequest, signal?: AbortSignal): Promise<RemoteMediaResult>;
  call: RelayCall;
  emit(event: DesktopEvent): void;
  waitForModelRetry?(attempt: number, signal: AbortSignal): Promise<void>;
  pluginLoader?: {
    load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
  };
}
interface ActiveRun {
  thread: LocalThread;
  segment: {
    id: string;
    initialPage: LocalThread;
    projection: ActiveStreamProjection;
    statusFrames: Map<string, UIMessageChunk>;
    nextIndex: number;
  };
  turn: RuntimeTurn;
  done: Promise<void>;
  inputs: LocalTurnInputs;
}

function failureMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

type AnyUIMessage = UIMessage<unknown, any, any>;

function isPendingClientTool(part: AnyUIMessage["parts"][number]) {
  if (!isToolUIPart(part) || part.state !== "input-available" || part.providerExecuted) return false;
  const agent = part.toolMetadata?.agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return false;
  const agentMetadata = agent as Readonly<Record<string, unknown>>;
  if (agentMetadata.execution !== "client") return false;
  const toolName = getToolName(part);
  if (agentMetadata.uiKind === "ask-user") return toolName === "ask_user";
  return agentMetadata.uiKind === "agent-ui" && Object.hasOwn(uiAgentClientToolSchemas, toolName);
}

function hasPendingClientTools(messages: UIMessage[]) {
  const latest = messages.at(-1) as AnyUIMessage | undefined;
  return latest?.role === "assistant" && latest.parts.some(isPendingClientTool);
}

function latestRecordedModel(messages: AnyUIMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const metadata = message?.role === "assistant" ? message.metadata : undefined;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
    const record = metadata as Record<string, unknown>;
    if (record.status === "completed" && typeof record.providerId === "string" && typeof record.model === "string") {
      return { messageId: message.id, providerId: record.providerId, model: record.model };
    }
  }
  return null;
}

function immutableToolIdentity(part: ReturnType<typeof asToolPart>) {
  return Object.fromEntries(
    Object.entries(part).filter(
      ([key, value]) =>
        value !== undefined && !["state", "output", "errorText", "preliminary", "approval"].includes(key),
    ),
  );
}

function asToolPart(part: AnyUIMessage["parts"][number]) {
  if (!isToolUIPart(part)) throw new Error("客户端工具结果包含无效工具");
  return part;
}

function mergeClientContinuation(persisted: AnyUIMessage, client: AnyUIMessage, uiAgentEnabled: boolean): AnyUIMessage {
  if (persisted.role !== "assistant" || client.role !== "assistant" || persisted.id !== client.id) {
    throw new Error("客户端工具结果未对应当前助手消息");
  }
  if (!isDeepStrictEqual(persisted.metadata, client.metadata) || persisted.parts.length !== client.parts.length) {
    throw new Error("客户端工具结果不能修改助手消息");
  }
  let completed = 0;
  const parts = persisted.parts.map((original, index) => {
    const response = client.parts[index];
    if (!response || !isToolUIPart(original)) {
      if (!isDeepStrictEqual(original, response)) throw new Error("客户端工具结果不能修改助手内容");
      return original;
    }
    if (!isToolUIPart(response) || response.toolCallId !== original.toolCallId) {
      throw new Error("客户端工具结果不能重排工具调用");
    }
    if (isDeepStrictEqual(original, response)) return original;
    const pendingClientTool = isPendingClientTool(original);
    const pendingApproval = original.state === "approval-requested";
    if (!pendingClientTool && !pendingApproval) throw new Error(`工具 ${original.toolCallId} 不等待客户端结果`);
    if (!isDeepStrictEqual(immutableToolIdentity(response), immutableToolIdentity(original))) {
      throw new Error(`工具 ${original.toolCallId} 身份不匹配`);
    }
    if (pendingApproval) {
      if (original.approval.isAutomatic) throw new Error("自动审批不能由客户端回答");
      if (
        response.state !== "approval-responded" ||
        typeof response.approval.approved !== "boolean" ||
        ("output" in response && response.output !== undefined) ||
        ("errorText" in response && response.errorText !== undefined) ||
        !isDeepStrictEqual(approvalRequestIdentity(response.approval), approvalRequestIdentity(original.approval))
      ) {
        throw new Error(`工具 ${original.toolCallId} 的审批响应无效`);
      }
      completed++;
      return response;
    }
    if ("approval" in response && response.approval !== undefined) {
      throw new Error("客户端工具结果不能引入审批");
    }
    if (response.state !== "output-available" && response.state !== "output-error") {
      throw new Error(`工具 ${original.toolCallId} 的页面结果状态无效`);
    }
    if (response.state === "output-error") {
      if (!response.errorText || response.errorText.length > 4000 || response.output !== undefined) {
        throw new Error(`工具 ${original.toolCallId} 的页面错误结果无效`);
      }
    }
    if (response.state === "output-available") {
      if (("preliminary" in response && response.preliminary) || response.errorText !== undefined) {
        throw new Error("客户端工具完成结果无效");
      }
      const toolName = getToolName(original);
      if (toolName === "ask_user") {
        const input = askUserInputSchema.safeParse(original.input);
        if (!input.success) throw new Error("ask_user 输入无效");
        const parsed = toolOutcomeSchema(askUserResponseSchema).safeParse(response.output);
        if (!parsed.success || parsed.data.status !== "completed") throw new Error("ask_user 回答无效");
        const ids = new Set(input.data.questions.map(({ id }) => id));
        const answers = parsed.data.data.answers;
        if (Object.keys(answers).length !== ids.size || Object.keys(answers).some((id) => !ids.has(id))) {
          throw new Error("ask_user 回答必须覆盖全部问题");
        }
        if (Object.values(answers).some((answer) => answer.answers.length !== 1)) {
          throw new Error("ask_user 每个问题只能提交一个答案");
        }
      } else {
        if (!uiAgentEnabled) throw new Error("当前轮次未启用页面工具");
        const schema = uiAgentClientToolSchemas[toolName as keyof typeof uiAgentClientToolSchemas];
        if (!schema?.input.safeParse(original.input).success) throw new Error(`${toolName} 页面工具输入无效`);
        const parsed = toolOutcomeSchema(schema.output as ZodType<unknown>).safeParse(response.output);
        if (!parsed.success || parsed.data.status !== "completed") throw new Error(`${toolName} 页面工具结果无效`);
      }
    }
    completed++;
    return response;
  });
  if (completed === 0) throw new Error("客户端续接没有新的工具结果");
  return { ...persisted, parts };
}

export class DesktopSessionManager {
  readonly journal: LocalJournal;
  private readonly plugins: NonNullable<DesktopSessionOptions["pluginLoader"]>;
  private readonly workspaces: LocalWorkspaces;
  private readonly sessions = new Map<string, { policy: string; services: SessionServices }>();
  private active = new Map<string, ActiveRun>();
  private closed = false;
  private readonly appCalls = new Map<string, { id: string; controller: AbortController }>();
  private observedWorkspaceEpochs = new Map<string, number>();
  constructor(private readonly options: DesktopSessionOptions) {
    this.journal = new LocalJournal(options.directory);
    this.options = {
      ...options,
      directory: realpathSync(options.directory),
      controlDirectories: options.controlDirectories.map((path) => realpathSync(path)),
    };
    this.workspaces = new LocalWorkspaces(
      {
        supervisor: options.supervisor,
        executable: options.executable,
        fileWorker: options.fileWorker,
        protectedPaths: this.options.controlDirectories,
      },
      (root, paths) => {
        for (const threadId of this.journal.workspaceThreadIds(root)) {
          options.emit({ type: "files", threadId, paths });
        }
      },
    );
    this.plugins = options.pluginLoader ?? new PluginManager();
    const startup = this.journal.claimStartupRecoveries();
    for (const { threadId, error } of startup.interrupt) {
      const thread = this.journal.get(threadId);
      thread.status = "interrupted";
      thread.error = error;
      const committed = new Set(
        thread.messages
          .filter(
            (message) =>
              message.role === "assistant" &&
              (message.metadata as { runId?: string } | undefined)?.runId === thread.turnId,
          )
          .flatMap((message) => message.parts.flatMap((part) => (part.type === "steering-message" ? [part.id] : []))),
      );
      for (const input of thread.pendingInputs) {
        if (input.turnId !== thread.turnId || (input.state !== "accepted" && input.state !== "delivered")) continue;
        if (committed.has(input.id)) input.state = "delivered";
        else if (input.reason) input.state = "not_delivered";
        else {
          input.state = "unconfirmed";
          input.reason = "应用退出前未能保存完整的投递记录";
        }
      }
      thread.messages = finalizeInterruptedMessages(thread.messages, thread.error);
      thread.updatedAt = new Date().toISOString();
      this.journal.save(thread);
    }
    for (const { threadId, decision } of startup.recover) {
      const thread = this.journal.get(threadId);
      if (decision === "regenerate-model") {
        const latest = thread.messages.at(-1);
        if (latest?.role === "assistant") thread.messages[thread.messages.length - 1] = { ...latest, parts: [] };
      }
      queueMicrotask(() => {
        if (!this.closed && !this.active.has(threadId)) this.start(thread);
      });
    }
  }
  getFeedbackTarget(id: string, messageId: string) {
    return this.journal.getFeedbackTarget(id, messageId);
  }
  get(id: string) {
    return this.active.get(id)?.thread ?? this.journal.get(id);
  }
  private metadata(id: string) {
    return this.active.get(id)?.thread ?? this.journal.metadata(id);
  }
  private save(thread: LocalThread, changePath = false, durationMs?: number, model?: string) {
    thread.updatedAt = new Date().toISOString();
    const startedAt = this.journal.save(thread, changePath, durationMs, model);
    this.options.emit({
      type: "thread",
      thread: this.journal.page(thread.id),
    });
    return startedAt;
  }
  private emitStreamChunk(threadId: string, chunk: UIMessageChunk, statusKey?: string) {
    const segment = this.active.get(threadId)?.segment;
    if (!segment) return;
    segment.projection.apply(chunk);
    if (statusKey) {
      // Reconnect also restores the current transient indicators, in emission order.
      segment.statusFrames.delete(statusKey);
      segment.statusFrames.set(statusKey, chunk);
    }
    const index = segment.nextIndex++;
    this.options.emit({
      type: "stream",
      threadId,
      segmentId: segment.id,
      index,
      chunk,
    });
  }
  async create(
    workspace: string,
    providerId: string,
    reasoningEffort: ReasoningEffort,
    authorizationMode: LocalAuthorizationMode,
    pluginActivations: LocalPluginActivation[],
  ) {
    if (this.closed) throw new Error("本地运行时正在关闭");
    const config = await this.options.config(providerId, reasoningEffort, new AbortController().signal);
    const thread: LocalThread = {
      id: randomUUID(),
      mode: "local",
      title: "本地会话",
      workspace: await realpath(workspace),
      providerId,
      reasoningEffort,
      authorizationMode,
      pluginActivations: structuredClone(pluginActivations),
      status: "idle",
      turnId: null,
      error: null,
      updatedAt: new Date().toISOString(),
      pendingInputs: [],
      contextUsage: null,
      messages: [],
      branches: [],
      historyCursor: null,
    };
    await this.workspaces.open(thread.workspace);
    this.save(thread, false, undefined, config.model);
    return thread;
  }
  async file(id: string, operation: Record<string, unknown>) {
    const thread = this.metadata(id);
    const profile = compilePermissionProfile(permissionProfileIdForAuthorizationMode(thread.authorizationMode), {
      workspaceRoot: thread.workspace,
    }).profile;
    return this.workspaces.access(thread.workspace, (workspace) =>
      workspace.sandbox.file(profile, operation, undefined, attachmentDirectory(this.options.directory, thread.id)),
    );
  }
  workspaceFilePath(id: string, path: string) {
    return selectedWorkspacePath(this.metadata(id).workspace, path, this.options.controlDirectories);
  }
  async importAttachment(id: string, filename: string, bytes: Uint8Array) {
    const { workspace } = this.metadata(id);
    return this.workspaces.access(workspace, async () => {
      this.metadata(id);
      const root = attachmentDirectory(this.options.directory, id);
      return storeAttachment(root, filename, bytes);
    });
  }
  openStream(id: string): LocalStream {
    const active = this.active.get(id);
    const segment = active?.segment;
    return {
      thread: active
        ? {
            ...active.thread,
            messages: active.segment.initialPage.messages,
            branches: active.segment.initialPage.branches,
            historyCursor: active.segment.initialPage.historyCursor,
          }
        : this.journal.page(id),
      segment: segment
        ? {
            id: segment.id,
            chunks: [...segment.projection.snapshot(), ...segment.statusFrames.values()],
            nextIndex: segment.nextIndex,
          }
        : null,
    };
  }
  async forkThread(id: string, target: string) {
    const source = this.journal.get(id);
    if (this.closed || this.active.has(id) || source.status === "waiting") throw new Error("请先结束当前轮次");
    const index = source.messages.findIndex((m) => m.id === target && m.role === "assistant");
    if (index < 0) throw new Error("回答不存在");
    const newId = randomUUID();
    const oldRoot = attachmentDirectory(this.options.directory, id);
    const newRoot = attachmentDirectory(this.options.directory, newId);
    try {
      const exists = await stat(oldRoot).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return null;
      });
      if (exists) await cp(oldRoot, newRoot, { recursive: true, errorOnExist: true, force: false });
      const messages: UIMessage[] = JSON.parse(
        JSON.stringify(source.messages.slice(0, index + 1)),
        (_key, value: unknown) => (typeof value === "string" ? value.replaceAll(oldRoot + "/", newRoot + "/") : value),
      );
      this.save(
        {
          ...source,
          id: newId,
          title: source.title + " · 分支",
          messages: finalizeInterruptedMessages(messages, "已在原会话结束"),
          turnId: null,
          status: "idle",
          pendingInputs: [],
          contextUsage: null,
          error: null,
          clientCapabilities: {},
        },
        false,
        undefined,
        this.journal.threadModel(source.id),
      );
      return newId;
    } catch (error) {
      await rm(newRoot, { recursive: true, force: true });
      throw error;
    }
  }
  changeHistory(
    id: string,
    expectedLeaf: string,
    action: Parameters<NonNullable<DesktopBridge["changeHistory"]>>[2],
    clientCapabilities: LocalClientCapabilities = {},
  ) {
    if (this.closed || this.active.has(id)) throw new Error("当前无法修改会话历史");
    const thread = this.journal.get(id);
    if (thread.status === "waiting" || thread.status === "running") throw new Error("请先结束当前轮次");
    if (thread.messages.at(-1)?.id !== expectedLeaf) throw new Error("会话历史已变化，请重新选择消息");
    thread.contextUsage = null;
    thread.pendingInputs = [];
    thread.error = null;
    if (action.type === "select") {
      if (
        !thread.branches.some((group) =>
          group.candidates.some((candidate) => candidate.leaf_message_id === action.target),
        )
      )
        throw new Error("候选回答不存在");
      thread.messages = this.journal.get(id, action.target).messages;
      thread.turnId = null;
      thread.status = "idle";
      this.save(thread, true);
      return;
    }
    const index = thread.messages.findIndex((message) => message.id === action.target);
    if (thread.messages[index]?.role !== (action.type === "edit" ? "user" : "assistant"))
      throw new Error("消息不可编辑或重新生成");
    thread.messages = thread.messages.slice(0, index);
    thread.messages.push(
      action.type === "edit"
        ? { id: randomUUID(), role: "user", parts: action.parts }
        : { id: randomUUID(), role: "assistant", parts: [] },
    );
    thread.turnId = randomUUID();
    thread.clientCapabilities = structuredClone(clientCapabilities);
    this.start(thread, true);
  }
  send(id: string, parts: LocalUserMessagePart[], messageId: string, clientCapabilities: LocalClientCapabilities = {}) {
    if (this.active.has(id)) throw new Error("当前会话仍在执行");
    if (this.closed) throw new Error("本地运行时正在关闭");
    const thread = this.get(id);
    if (thread.status === "waiting") throw new Error("请先处理等待中的工具，或停止当前轮次");
    thread.turnId = randomUUID();
    thread.pendingInputs = [];
    thread.clientCapabilities = structuredClone(clientCapabilities);
    thread.error = null;
    if (thread.messages.length === 0) thread.title = localUserMessagePreview(parts).slice(0, 80);
    thread.messages.push({ id: messageId, role: "user", parts: structuredClone(parts) });
    return this.start(thread);
  }
  continueClientTool(id: string, expectedTurnId: string, message: UIMessage) {
    if (this.closed) throw new Error("本地运行时正在关闭");
    if (this.active.has(id)) throw new Error("会话仍在执行");
    const thread = this.get(id);
    if (thread.status !== "waiting" || thread.turnId !== expectedTurnId) {
      throw new Error("页面工具所对应的轮次已经变化");
    }
    const latest = thread.messages.at(-1);
    if (!latest) throw new Error("当前轮次没有可续接的助手消息");
    thread.messages[thread.messages.length - 1] = mergeClientContinuation(
      latest,
      message,
      thread.clientCapabilities?.uiAgent === "ui-sdk",
    );
    this.save(thread, true);
    if (!hasPendingClientTools(thread.messages) && !hasPendingToolApprovals(thread.messages)) return this.start(thread);
    return null;
  }
  async submitRunInput(
    id: string,
    expectedTurnId: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    mode: LocalPendingInput["mode"],
  ): ReturnType<DesktopBridge["submitRunInput"]> {
    if (this.closed) throw new Error("本地运行时正在关闭");
    const thread = this.get(id);
    const existing = thread.pendingInputs.find((input) => input.id === messageId);
    if (existing) {
      if (
        existing.turnId !== expectedTurnId ||
        !isDeepStrictEqual(existing.parts ?? [{ type: "text", text: existing.text }], parts) ||
        existing.mode !== mode
      ) {
        throw new Error("补充消息标识已绑定到不同的内容或轮次");
      }
      return { admission: "duplicate" as const, turnId: existing.turnId };
    }
    const active = this.active.get(id);
    if (thread.turnId !== expectedTurnId) throw new Error("当前轮次已经变化，请刷新后重试");
    if (active?.inputs.boundary) {
      await active.inputs.boundary;
      return this.submitRunInput(id, expectedTurnId, parts, messageId, mode);
    }
    if (thread.status !== "waiting" && (!active || thread.status !== "running" || active.turn.signal.aborted))
      throw new Error("当前轮次已经结束，请作为新消息发送");
    const pending: LocalPendingInput = {
      id: messageId,
      turnId: expectedTurnId,
      text: localUserMessagePreview(parts),
      parts,
      mode,
      state: "accepted",
    };
    thread.pendingInputs.push(pending);
    this.save(thread);
    return { admission: "accepted", turnId: expectedTurnId };
  }
  async setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode) {
    const thread = this.get(id);
    const target = thread.turnId ? this.journal.activeTurnSettingsTarget(thread.turnId) : null;
    const futureChanged = thread.authorizationMode !== authorizationMode;
    const activeChanged = Boolean(target && target.settings.authorizationMode !== authorizationMode);
    if (!futureChanged && !activeChanged) return;
    const active = this.active.has(id);
    const session = active || thread.status === "waiting" ? undefined : this.sessions.get(id);
    const updated = { ...thread, authorizationMode };
    if (futureChanged) {
      this.save(updated);
      Object.assign(thread, updated);
    }
    const activeSettings =
      target && activeChanged ? this.journal.updateTurnSettings(target, { authorizationMode }) : null;
    const settingsRevision = (activeSettings?.revision ?? this.journal.settingsRevision(id)).toString();
    this.emitThreadSettings(
      activeSettings ? { id, ...activeSettings.settings } : updated,
      "next-step",
      settingsRevision,
    );
    if (session) {
      this.sessions.delete(id);
      await session.services.close();
    }
  }
  async setModelBinding(id: string, providerId: string, reasoningEffort: ReasoningEffort) {
    const thread = this.get(id);
    const target = thread.turnId ? this.journal.activeTurnSettingsTarget(thread.turnId) : null;
    const futureChanged = thread.providerId !== providerId || thread.reasoningEffort !== reasoningEffort;
    const activeChanged = Boolean(
      target && (target.settings.providerId !== providerId || target.settings.reasoningEffort !== reasoningEffort),
    );
    if (!futureChanged && !activeChanged) return;
    const config = await this.options.config(providerId, reasoningEffort, new AbortController().signal);
    const active = this.active.has(id);
    const updated = { ...thread, providerId, reasoningEffort };
    if (futureChanged) {
      if (!active && thread.status !== "waiting") updated.contextUsage = null;
      this.save(updated, false, undefined, config.model);
      Object.assign(thread, updated);
    }
    const activeSettings =
      target && activeChanged
        ? this.journal.updateTurnSettings(target, {
            providerId,
            model: config.model,
            reasoningEffort,
          })
        : null;
    const settingsRevision = (activeSettings?.revision ?? this.journal.settingsRevision(id)).toString();
    this.emitThreadSettings(
      activeSettings ? { id, ...activeSettings.settings } : updated,
      "next-step",
      settingsRevision,
    );
  }
  private emitThreadSettings(
    thread: Pick<LocalThread, "id" | "providerId" | "reasoningEffort" | "authorizationMode">,
    effectiveAt: "next-step" | "current-step",
    settingsRevision: string,
  ) {
    this.emitStreamChunk(
      thread.id,
      {
        type: "data-thread-settings",
        data: {
          providerId: thread.providerId,
          reasoningEffort: thread.reasoningEffort,
          authorizationMode: thread.authorizationMode,
          settingsRevision,
          effectiveAt,
        },
        transient: true,
      },
      `settings-${effectiveAt}`,
    );
  }
  private start(thread: LocalThread, changePath = false) {
    if (this.closed) throw new Error("本地运行时正在关闭");
    thread.status = "running";
    thread.error = null;
    const startedAt = this.save(thread, changePath);
    if (!startedAt) throw new Error("本地轮次缺少开始时间");
    const elapsedMs = startTurnTimer(startedAt);
    const segment = {
      id: randomUUID(),
      initialPage: this.journal.page(thread.id),
      projection: new ActiveStreamProjection(),
      statusFrames: new Map(),
      nextIndex: 0,
    };
    const turn = new RuntimeTurn();
    if (!thread.turnId) throw new Error("本地轮次缺少标识");
    const inputs = new LocalTurnInputs(thread, () => this.save(thread));
    const done = Promise.resolve().then(() => this.run(thread, turn, inputs, elapsedMs));
    this.active.set(thread.id, { turn, done, inputs, thread, segment });
    void done
      .finally(() => {
        this.active.delete(thread.id);
        inputs.open();
        this.options.emit({
          type: "stream",
          threadId: thread.id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
      })
      .catch(() => undefined);
    return segment.id;
  }
  private async prepare(thread: LocalThread, scope: TurnScope) {
    const signal = scope.signal;
    const runWorkspace = await this.workspaces.open(thread.workspace);
    scope.defer(async () => {
      await runWorkspace.queue;
    });
    signal.throwIfAborted();
    const turnId = thread.turnId;
    if (!turnId) throw new Error("本地轮次缺少标识");
    const { snapshot: pluginSnapshot, bodies } = await resolveDesktopPlugins(
      this.options.directory,
      this.journal.getPluginSnapshot(turnId),
      thread.pluginActivations,
      (selection, abort) => this.options.resolvePlugins(selection, abort),
      signal,
    );
    this.journal.savePluginSnapshot(turnId, pluginSnapshot);
    const pluginContext: AgentPluginContext = {
      signal,
    };
    const pluginSet = await this.plugins.load(pluginSnapshot, pluginContext);
    scope.defer(() => pluginSet.dispose());
    if (pluginSet.skills.some((skill) => !bodies.has(`${skill.pluginId}:${skill.name}`))) {
      throw new Error("本地执行尚未配置插件 Skill asset loader");
    }
    let settings = this.journal.turnAdmissionSettings(turnId);
    let config = await this.options.config(settings.providerId, settings.reasoningEffort, signal);
    const turnModel = { turnId, providerId: config.providerId, model: config.model };
    let model = relayModel(config, this.options.call);
    const compactionModel = relayModel(config, this.options.call);
    const modelRetry = createModelStreamRetryPolicy({
      signal,
      emit: (event) =>
        this.emitStreamChunk(thread.id, { type: "data-model-retry", data: event, transient: true }, "model-retry"),
      ...(this.options.waitForModelRetry
        ? { wait: (attempt: number) => this.options.waitForModelRetry!(attempt, signal) }
        : {}),
    });
    const publishContextCompaction: NonNullable<RuntimeTurnSettings<Record<string, unknown>>["onCompaction"]> = (
      event,
    ) =>
      this.emitStreamChunk(
        thread.id,
        { type: "data-context-compaction", data: event, transient: true },
        "context-compaction",
      );
    const publishContextUsage = (
      snapshot: NonNullable<ReturnType<typeof finalizeSessionContext>>,
      estimated: boolean,
    ): LocalThread["contextUsage"] => {
      const value: NonNullable<LocalThread["contextUsage"]> = {
        contextWindow: config.contextWindow,
        autoCompactAt: resolveContextWindow(config).compactAt,
        usedTokens: snapshot.usedTokens,
        estimated,
        compacted: this.journal.getCheckpoint(thread.id) !== null,
        categories: snapshot.categories.map((category) => ({
          id: category.id === "session" ? "conversation" : category.id,
          tokens: category.tokens,
        })),
      };
      this.emitStreamChunk(thread.id, { type: "data-context-usage", data: value, transient: true }, "context-usage");
      return value;
    };
    let latestContextSnapshot = thread.contextUsage
      ? {
          version: 1 as const,
          usedTokens: thread.contextUsage.usedTokens,
          inputTokens: thread.contextUsage.usedTokens,
          retainedOutputTokens: 0,
          breakdownEstimated: true as const,
          categories: thread.contextUsage.categories.map((category) => ({
            id: category.id === "conversation" ? ("session" as const) : category.id,
            tokens: category.tokens,
          })),
        }
      : undefined;
    const publishActiveContextUsage = (activeContextTokens: number) => {
      const snapshot = rebaseSessionContextSnapshot(latestContextSnapshot, activeContextTokens);
      latestContextSnapshot = snapshot;
      thread.contextUsage = publishContextUsage(snapshot, true);
    };
    const portableTools = createPortableToolRegistry({
      model: {
        name: config.model,
        model,
        contextLimits: config,
      },
      webSearch: (input, options) => this.options.webSearch(input, options.abortSignal),
      uiAgent: thread.clientCapabilities?.uiAgent === "ui-sdk",
      skillSource: { skills: [...bodies.values()], activeSkillName: continuedSkillName(thread.messages.at(-1)) },
    });
    const mediaOwnerRef = (toolCallId: string) =>
      createHash("sha256")
        .update(JSON.stringify([thread.id, turnId, toolCallId]))
        .digest("hex");
    const attachmentRoot = attachmentDirectory(this.options.directory, thread.id);
    const mediaTools = createMediaToolManifests({
      generateImages: async (input, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(thread, input.reference_paths, ["image/"], attachmentRoot);
        const remote = await this.options.media(
          { tool: "generate_images", ownerRef, input, references },
          options.abortSignal,
        );
        return persistRemoteMedia(thread, ownerRef, remote, input, options.abortSignal);
      },
      generateVideo: async (input, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(
          thread,
          input.reference_paths,
          ["image/", "video/", "audio/"],
          attachmentRoot,
        );
        const remote = await this.options.media(
          { tool: "generate_video", ownerRef, input, references },
          options.abortSignal,
        );
        return persistRemoteMedia(thread, ownerRef, remote, input, options.abortSignal);
      },
    });
    const workspacePermission = compilePermissionProfile(":workspace", { workspaceRoot: thread.workspace });
    const activePermission = {
      id: permissionProfileIdForAuthorizationMode(settings.authorizationMode),
      profile: permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile),
    };
    const policy = settings.authorizationMode;
    let session = this.sessions.get(thread.id);
    if (session?.policy !== policy) {
      await session?.services.close();
      session = { policy, services: new SessionServices() };
      this.sessions.set(thread.id, session);
    }
    const orchestrator = new ToolOrchestrator({
      continuation: thread.messages.at(-1),
      permissionHistory: thread.messages,
      authorizationMode: settings.authorizationMode,
      workspacePermissionProfile: workspacePermission.profile,
      networkPermissionRequests: "enabled",
      fileSystemPolicy: {
        workspaceRoot: "/",
        workingDirectory: thread.workspace,
        immutableWriteRoots: this.options.controlDirectories,
      },
      execPolicy: new ExecPolicy(),
      approvalReviewer: createModelApprovalReviewer(
        () => model,
        () => signal,
      ),
      sessionServices: session.services,
    });
    scope.defer(() => orchestrator.close());
    const { environment, executionManifests } = localExecutionTools(
      { workspace: thread.workspace, authorizationMode: settings.authorizationMode },
      this.workspaces,
      activePermission,
      orchestrator,
      attachmentRoot,
    );
    const { tools, activeTools, toolCallers, toolOrder, toolSources, manifests } = buildAgentToolRouter(
      [...portableTools.manifests, ...mediaTools, ...executionManifests],
      pluginSet.manifests,
      {
        loadedTools: restoreToolLoadout(thread.messages),
        effectJournal: this.journal.toolEffectJournal(turnId),
      },
    );
    let contextEstimate: ContextEstimate | undefined;
    const contextCaptureMiddleware: LanguageModelV4Middleware = {
      specificationVersion: "v4",
      transformParams: async ({ params }) => {
        contextEstimate = estimateSessionContext({ prompt: params.prompt, tools: params.tools, toolSources });
        const snapshot = finalizeSessionContext(contextEstimate, EMPTY_RUNTIME_TOKEN_USAGE);
        if (snapshot) {
          latestContextSnapshot = snapshot;
          publishContextUsage(snapshot, true);
        }
        return params;
      },
    };
    const original = structuredClone(thread.messages);
    const reserved = original.at(-1);
    const reservedId = reserved?.role === "assistant" && reserved.parts.length === 0 ? original.pop()?.id : undefined;
    const checkpoint = this.journal.getCheckpoint(thread.id);
    const priorModel = latestRecordedModel(original);
    const measuredContextTokens =
      thread.contextUsage &&
      !thread.contextUsage.estimated &&
      thread.contextUsage.contextWindow === config.contextWindow &&
      priorModel?.providerId === turnModel.providerId &&
      priorModel.model === turnModel.model
        ? thread.contextUsage.usedTokens
        : undefined;
    const projected = await projectRuntimeContext({
      messages: original,
      tools,
      model: compactionModel,
      limits: config,
      previousUsage:
        measuredContextTokens != null && priorModel
          ? { activeContextTokens: measuredContextTokens, throughMessageId: priorModel.messageId }
          : undefined,
      checkpoint,
      signal,
      compactionRetry: modelRetry,
      onContextUsage: publishActiveContextUsage,
      onCompaction: publishContextCompaction,
      saveCheckpoint: async (checkpoint) => this.journal.saveCheckpoint(thread.id, checkpoint),
    });
    const assistantId = reservedId ?? (original.at(-1)?.role === "assistant" ? original.at(-1)!.id : randomUUID());
    const instructions = () =>
      buildInstructionPlan({
        modelInstructions: config.instructions,
        input: { memories: [] },
        contributions: { skills: portableTools.skills },
        environment,
      }).render();
    let currentInstructions = instructions();
    const recovery = this.journal.recoveryBinding(turnId);
    const activeSkillName = continuedSkillName(thread.messages.at(-1));
    const historyIndex = original.findIndex(({ id }) => id === recovery.historyMessageId);
    if (historyIndex < 0) throw new Error("本地恢复历史边界不在当前 rollout 分支");
    this.journal.persistRecoveryBoundary(turnId, {
      historyMessageId: recovery.historyMessageId,
      historyRevision: recovery.historyRevision,
      historyDigest: localRuntimeDigest(original.slice(0, historyIndex + 1)),
      instructionDigest: localRuntimeDigest(currentInstructions),
      toolCatalogDigest: localRuntimeDigest(
        manifests.map(({ name, exposure, policy, planning }) => ({ name, exposure, policy, planning })),
      ),
      workspaceDigest: localRuntimeDigest({ location: "local", persistence: "host", root: thread.workspace }),
      compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
      remoteBinding: null,
      snapshot: {
        schemaVersion: 3,
        execution: {
          operation: recovery.operation,
          assistantMessageId: assistantId,
          reasoningEffort: settings.reasoningEffort,
          authorizationMode: settings.authorizationMode,
          pluginActivations: thread.pluginActivations.map(({ pluginId, bindings }) => ({
            pluginId,
            ...(bindings ? { bindings } : {}),
          })),
          skills: portableTools.skills.map(({ name, description }) => ({ id: name, name, description })),
          generateTitle: false,
          activeSkillName,
          ...(thread.clientCapabilities ? { clientCapabilities: thread.clientCapabilities } : {}),
          instructions: currentInstructions,
          providerBinding: {
            id: config.providerId,
            model: config.model,
            baseUrl: "desktop-relay://inference",
            contextWindow: config.contextWindow,
            maxOutputTokens: config.maxOutputTokens,
            supportsImageInput: true,
            providerKind: "desktop_relay",
          },
        },
      },
    });
    let activeStepIndex: number | undefined;
    return {
      messages: projected.messages,
      settings: {
        model,
        compactionModel,
        contextLimits: config,
        compactionRetry: modelRetry,
        onContextUsage: publishActiveContextUsage,
        onCompaction: publishContextCompaction,
        stepCheckpoint: { assistantId, save: projected.saveStepCheckpoint },
        middleware: [contextCaptureMiddleware, modelRetry.middleware],
        tools,
        toolApproval: orchestrator.toolApproval,
        activeTools,
        toolOrder,
        experimental_toolCallers: toolCallers as never,
        maxOutputTokens: config.maxOutputTokens,
        maxRetries: 0,
        instructions: currentInstructions,
        captureStep: async () => {
          const target = this.journal.activeTurnSettingsTarget(turnId);
          if (!target) throw new Error("本地 model step 缺少活动 attempt 设置目标");
          const { providerId, reasoningEffort, authorizationMode } = target.settings;
          const next = { providerId, reasoningEffort, authorizationMode };
          const policyChanged = settings.authorizationMode !== authorizationMode;
          const modelChanged = settings.providerId !== providerId || settings.reasoningEffort !== reasoningEffort;
          if (modelChanged) {
            config = await this.options.config(providerId, reasoningEffort, signal);
            model = relayModel(config, this.options.call);
            portableTools.setModel({ name: config.model, model, contextLimits: config });
          }
          if (policyChanged) {
            const permission = permissionProfileForAuthorizationMode(authorizationMode, workspacePermission.profile);
            await orchestrator.activateAuthorizationMode(authorizationMode);
            session.policy = authorizationMode;
            Object.assign(environment.permissions, {
              profileId: permissionProfileIdForAuthorizationMode(authorizationMode),
              enforcement: permission.type,
              authorizationMode,
            });
            Object.assign(environment.network, {
              access: permission.type === "disabled" ? "public" : "restricted",
            });
          }
          if (policyChanged || modelChanged) currentInstructions = instructions();
          signal.throwIfAborted();
          activeStepIndex = this.journal.captureStep(target, {
            reasoningEffort,
            authorizationMode,
            instructions: currentInstructions,
            providerBinding: {
              id: config.providerId,
              model: config.model,
              baseUrl: "desktop-relay://inference",
              contextWindow: config.contextWindow,
              maxOutputTokens: config.maxOutputTokens,
              supportsImageInput: true,
              providerKind: "desktop_relay",
            },
          });
          Object.assign(turnModel, { providerId: config.providerId, model: config.model });
          settings = next;
          this.emitThreadSettings(
            { id: thread.id, ...next },
            "current-step",
            this.journal.turnSettingsRevision(turnId).toString(),
          );
          return { model, compactionModel: model, contextLimits: config, instructions: currentInstructions };
        },
        onStepEnd: (event) => {
          if (activeStepIndex == null) throw new Error("本地 model step 缺少持久化边界");
          this.journal.finishStep(turnId, activeStepIndex);
          activeStepIndex = undefined;
          const usage = runtimeTokenUsage(event.usage);
          const snapshot = finalizeSessionContext(contextEstimate, usage);
          contextEstimate = undefined;
          if (!snapshot) return;
          latestContextSnapshot = snapshot;
          thread.contextUsage = publishContextUsage(snapshot, !(usage.inputTokens != null && usage.inputTokens > 0));
          this.save(thread);
        },
        prepareStep: ({ messages }) => {
          runWorkspace.flushChanges();
          const observed = this.observedWorkspaceEpochs.get(thread.id) ?? 0;
          const changes = [...runWorkspace.changed].filter(([, epoch]) => epoch > observed).map(([path]) => path);
          this.observedWorkspaceEpochs.set(thread.id, runWorkspace.epoch);
          return changes.length > 0 ? { messages: appendWorkspaceChangeEvent(messages, changes) } : {};
        },
      } satisfies RuntimeTurnSettings<Record<string, unknown>>,
      host: { original, assistantId, turnModel },
    };
  }
  private async run(thread: LocalThread, turn: RuntimeTurn, inputs: LocalTurnInputs, elapsedMs: () => number) {
    let persistenceError: Error | undefined;
    try {
      const {
        result,
        tools,
        host: { original, assistantId, turnModel },
      } = await turn.start(async (scope) => ({ ...(await this.prepare(thread, scope)), inputs }));
      const stream = toAgentUIMessageStream({
        stream: result.stream,
        tools,
        originalMessages: original,
        generateMessageId: () => assistantId,
        messageMetadata: ({ part }) => ({
          runId: turnModel.turnId,
          providerId: turnModel.providerId,
          model: turnModel.model,
          status: part.type === "start" ? "streaming" : "completed",
          historyRevision: 0,
        }),
        onError: (error) => failureMessage(error, "本地执行失败"),
      });
      const projectedFileIds = new Set(
        original
          .filter((message) => message.role === "assistant" && message.id === assistantId)
          .flatMap((message) => message.parts)
          .flatMap((part) => (part.type === "data-file" ? [part.id] : [])),
      );
      const observed = stream.pipeThrough(
        new TransformStream<UIMessageChunk, UIMessageChunk>({
          transform: (incoming, controller) => {
            this.emitStreamChunk(thread.id, incoming);
            controller.enqueue(incoming);
            for (const file of fileDataChunks(incoming)) {
              if (file.type !== "data-file" || projectedFileIds.has(file.id)) continue;
              projectedFileIds.add(file.id);
              this.emitStreamChunk(thread.id, file);
              controller.enqueue(file);
            }
          },
        }),
      );
      const record = (message: UIMessage) => {
        const index = thread.messages.findIndex((item) => item.id === message.id);
        if (index < 0) thread.messages.push(message);
        else thread.messages[index] = message;
      };

      const journalStream = createUIMessageStream({
        originalMessages: original,
        generateId: () => assistantId,
        execute: ({ writer }) => writer.merge(observed),
        onStepEnd: ({ responseMessage }) => {
          record(responseMessage);
          try {
            this.save(thread);
          } catch (error) {
            persistenceError = error instanceof Error ? error : new Error(String(error));
            turn.cancel();
            throw persistenceError;
          }
        },
        onEnd: ({ responseMessage }) => {
          if (responseMessage.parts.length) record(responseMessage);
        },
        onError: (error) => {
          const failure = error instanceof Error ? error : new Error(String(error));
          if (!turn.cancelled) persistenceError ??= failure;
          return failure.message;
        },
      });
      await consumeStream({
        stream: journalStream,
        onError: (error) => {
          throw error;
        },
      });
      if (persistenceError) throw persistenceError;
      turn.signal.throwIfAborted();
      thread.status =
        hasPendingToolApprovals(thread.messages) || hasPendingClientTools(thread.messages) ? "waiting" : "idle";
    } catch (error) {
      thread.status = turn.cancelled && !persistenceError ? "cancelled" : "error";
      thread.error =
        thread.status === "cancelled" ? "已停止，磁盘上的修改仍保留" : failureMessage(error, "本地运行失败");
      thread.messages = finalizeInterruptedMessages(thread.messages, thread.error);
    } finally {
      try {
        await turn.dispose();
        if (thread.status !== "waiting") {
          const session = this.sessions.get(thread.id);
          if (session && session.policy !== thread.authorizationMode) {
            this.sessions.delete(thread.id);
            await session.services.close();
          }
          const settings = this.journal.turnSettings(thread.turnId!);
          if (settings.providerId !== thread.providerId || settings.reasoningEffort !== thread.reasoningEffort)
            thread.contextUsage = null;
        }
      } catch (error) {
        thread.status = "error";
        thread.error = error instanceof Error ? error.message : "本地运行资源释放失败";
        thread.messages = finalizeInterruptedMessages(thread.messages, thread.error);
      }
      if (thread.status !== "waiting") {
        this.finishPendingInputs(thread, turn.cancelled);
      }
      try {
        this.save(thread, false, elapsedMs());
      } catch {
        this.closed = true;
        for (const call of this.appCalls.values()) call.controller.abort();
        this.options.emit({ type: "runtime-error", message: "本地会话记录保存失败；执行已停止，请检查磁盘后重启应用" });
      }
    }
  }
  private finishPendingInputs(thread: LocalThread, cancelled: boolean) {
    thread.pendingInputs = thread.pendingInputs.filter((input) => input.state !== "delivered");
    for (const input of thread.pendingInputs) {
      if (input.state === "accepted") {
        input.state = "not_delivered";
        input.reason = cancelled ? "aborted" : (input.reason ?? "finished");
      }
    }
  }
  async stop(id: string) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    const drained = session?.services.close();
    const active = this.active.get(id);
    if (active) {
      active.turn.cancel();
      await active.done;
      await drained;
      return;
    }
    await drained;
    if (this.metadata(id).status === "waiting") {
      const thread = this.get(id);
      thread.status = "cancelled";
      thread.error = "用户停止了等待工具响应的轮次";
      this.finishPendingInputs(thread, true);
      thread.messages = finalizeInterruptedMessages(thread.messages, thread.error);
      this.save(thread);
    }
  }
  cancelAppCall(id: string, requestId: string) {
    const active = this.appCalls.get(requestId);
    if (active?.id === id) active.controller.abort();
  }
  async callAppTool(id: string, requestId: string, toolCallId: string, name: string, args: Record<string, unknown>) {
    if (this.closed || this.appCalls.has(requestId)) throw new Error("工具请求不可用");
    const thread = this.journal.get(id);
    const receipt = findAppCallback(
      thread.messages.filter((message) => message.role === "assistant").flatMap((message) => message.parts),
      toolCallId,
      name,
    );
    const selection = thread.pluginActivations.filter((p) => p.pluginId === receipt.pluginId);
    if (!selection.length) throw new Error("此会话未启用该插件");
    const controller = new AbortController();
    this.appCalls.set(requestId, { id, controller });
    try {
      const { snapshot } = await resolveDesktopPlugins(
        this.options.directory,
        null,
        selection,
        (selected, signal) => this.options.resolvePlugins(selected, signal),
        controller.signal,
      );
      if (snapshot.plugins.some((p) => p.manifest.source === "system" || p.manifest.trust === "system"))
        throw new Error("系统插件需要云端执行");
      return await callMcpAppTool(snapshot, receipt, args, controller.signal);
    } catch {
      throw new Error("工具调用未完成，请重新执行原工具");
    } finally {
      this.appCalls.delete(requestId);
    }
  }
  async remove(id: string) {
    for (const call of this.appCalls.values()) if (call.id === id) call.controller.abort();
    const { workspace } = this.metadata(id);
    await this.stop(id);
    this.observedWorkspaceEpochs.delete(id);
    this.journal.remove(id);
    await this.workspaces.drain(workspace);
    await rm(attachmentDirectory(this.options.directory, id), { recursive: true, force: true });
  }
  async close() {
    this.closed = true;
    for (const call of this.appCalls.values()) call.controller.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
    await Promise.all([...this.sessions.values()].map((session) => session.services.close()));
    this.sessions.clear();
    await this.workspaces.close();
    this.journal.close();
  }
}
