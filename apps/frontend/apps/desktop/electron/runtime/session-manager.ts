import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, realpath, rm, stat } from "node:fs/promises";

import {
  ActiveStreamProjection,
  SessionKernel,
  SessionKernelDriver,
  startTurnTimer,
  findAppCallback,
  callMcpAppTool,
  PluginManager,
  type AgentPluginContext,
  type PluginActivation,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  finalizeInterruptedMessages,
  SessionServices,
  type WebSearchInput,
  type WebSearchOutput,
  compilePermissionProfile,
  permissionProfileIdForAuthorizationMode,
  askUserInputSchema,
  askUserResponseSchema,
  uiAgentClientToolSchemas,
  canonicalDigest,
  freezeToolResultOutput,
  StoredRuntimeSession,
  RuntimeSessionExecution,
  RuntimeInteractionResponseStaleError,
  RuntimeTurnAttemptOwnershipConflictError,
  type SessionView,
} from "@repo/agent-runtime";
import type { UIMessage, UIMessageChunk } from "ai";

import type {
  DesktopBridge,
  DesktopEvent,
  LocalAuthorizationMode,
  LocalClientCapabilities,
  LocalInteractionResponseCommand,
  LocalJsonValue,
  LocalPendingInput,
  LocalPluginActivation,
  LocalStream,
  LocalThread,
  LocalUserMessagePart,
} from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { localUserMessagePreview } from "../local-user-message";
import { attachmentDirectory, selectedWorkspacePath, storeAttachment } from "./attachments";
import { assertDesktopProviderConfig, DesktopKernelHost } from "./desktop-kernel-host";
import { LocalJournal, type LocalTurnRecoveryBoundary } from "./journal";
import { resolveDesktopPlugins } from "./local-plugins";
import type { RemoteMediaRequest, RemoteMediaResult } from "./media-tools";
import type { RelayCall } from "./relay-model";
import { DesktopSessionStore } from "./session-store";
import { LocalWorkspaces } from "./workspace";

class DesktopRunAbortError extends Error {
  override readonly name = "AbortError";

  constructor(readonly kind: "user-cancelled" | "host-shutdown") {
    super(kind);
  }
}

function desktopRunAbortKind(signal: AbortSignal): DesktopRunAbortError["kind"] | undefined {
  return signal.reason instanceof DesktopRunAbortError ? signal.reason.kind : undefined;
}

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
  controller: AbortController;
  done: Promise<void>;
  session: StoredRuntimeSession;
  attemptEpoch: number;
}

interface PreparedTurnAttempt {
  readonly session: StoredRuntimeSession;
  readonly attemptEpoch: number;
  readonly recoveryBoundary?: LocalTurnRecoveryBoundary;
}

interface ClaimedQueuedTurn {
  readonly thread: LocalThread;
  readonly prepared: PreparedTurnAttempt;
}

function runtimeUserParts(parts: LocalUserMessagePart[]) {
  return parts.map((part) =>
    part.type === "text"
      ? { kind: "text" as const, text: part.text }
      : { kind: "file" as const, mediaType: part.mediaType, filename: part.filename, url: part.url },
  );
}

type ImportedRuntimePart =
  | { type: "text"; text: string }
  | { type: "file"; mediaType: string; filename?: string; url?: string; unavailable?: true }
  | ({ type: "tool"; name: string; input: Record<string, LocalJsonValue> } & (
      | { output: LocalJsonValue }
      | { error: string }
    ));

function importedRuntimeHistory(messages: readonly UIMessage[]) {
  const history: Array<{
    id: string;
    role: "user" | "assistant";
    text: string;
    parts: ImportedRuntimePart[];
  }> = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const parts: ImportedRuntimePart[] = [];
    for (const part of message.parts) {
      if (part.type === "text") {
        parts.push({ type: "text", text: part.text });
        continue;
      }
      if (part.type === "file") {
        parts.push({
          type: "file",
          mediaType: part.mediaType,
          filename: part.filename,
          ...(part.url ? { url: part.url } : { unavailable: true }),
        });
        continue;
      }
      if (!part.type.startsWith("tool-")) continue;
      const tool = part as unknown as Record<string, unknown>;
      const base = {
        type: "tool" as const,
        name: part.type.slice("tool-".length),
        input:
          tool.input && typeof tool.input === "object" && !Array.isArray(tool.input)
            ? (tool.input as Record<string, LocalJsonValue>)
            : {},
      };
      if (tool.state === "output-available") parts.push({ ...base, output: tool.output as LocalJsonValue });
      else if (tool.state === "output-error" || tool.state === "output-denied") {
        parts.push({
          ...base,
          error: typeof tool.errorText === "string" ? tool.errorText : "Tool execution failed",
        });
      }
    }
    history.push({
      id: message.id,
      role: message.role,
      text: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
      parts,
    });
  }
  return history;
}

function runtimeCallTurnId(view: SessionView, callId: string): string | undefined {
  const call = view.calls[callId];
  if (!call) return undefined;
  if ("turnId" in call.owner) return call.owner.turnId;
  if ("modelRunId" in call.owner) {
    const owner = view.modelRuns[call.owner.modelRunId]?.owner;
    return owner && "turnId" in owner ? owner.turnId : undefined;
  }
  return "callId" in call.owner ? runtimeCallTurnId(view, call.owner.callId) : undefined;
}

function completedClientToolOutput(
  call: SessionView["calls"][string],
  value: LocalJsonValue | undefined,
): LocalJsonValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("客户端工具响应缺少结构化结果");
  const outcome = value as Record<string, unknown>;
  if (outcome.ok !== true || outcome.status !== "completed" || !("data" in outcome)) {
    throw new Error("客户端工具响应尚未完成");
  }
  if (call.capability.name === "ask_user") {
    const input = askUserInputSchema.safeParse(call.input);
    const output = askUserResponseSchema.safeParse(outcome.data);
    if (!input.success || !output.success) throw new Error("ask_user 响应无效");
    const ids = new Set(input.data.questions.map((question) => question.id));
    const answers = output.data.answers;
    if (Object.keys(answers).length !== ids.size || Object.keys(answers).some((id) => !ids.has(id))) {
      throw new Error("ask_user 响应必须覆盖全部问题");
    }
    if (Object.values(answers).some((answer) => answer.answers.length !== 1)) {
      throw new Error("ask_user 每个问题只能提交一个答案");
    }
    return value;
  }
  const schema = Object.hasOwn(uiAgentClientToolSchemas, call.capability.name)
    ? uiAgentClientToolSchemas[call.capability.name as keyof typeof uiAgentClientToolSchemas]
    : undefined;
  if (!schema || !schema.input.safeParse(call.input).success || !schema.output.safeParse(outcome.data).success) {
    throw new Error(`${call.capability.name} 客户端工具响应无效`);
  }
  return value;
}

function failureMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

export class DesktopSessionManager {
  readonly journal: LocalJournal;
  readonly store: DesktopSessionStore;
  private readonly plugins: NonNullable<DesktopSessionOptions["pluginLoader"]>;
  private readonly workspaces: LocalWorkspaces;
  private readonly sessions = new Map<string, { policy: string; services: SessionServices }>();
  private active = new Map<string, ActiveRun>();
  private closed = false;
  private readonly appCalls = new Map<string, { id: string; controller: AbortController }>();
  constructor(private readonly options: DesktopSessionOptions) {
    this.journal = new LocalJournal(options.directory);
    this.store = new DesktopSessionStore(options.directory);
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
        for (const threadId of this.store.workspaceSessionIds(root)) {
          options.emit({ type: "files", threadId, paths });
        }
      },
    );
    this.plugins = options.pluginLoader ?? new PluginManager();
    for (const { id } of this.store.list().items) {
      const thread = this.store.thread(id);
      if (thread.status === "running") {
        queueMicrotask(() => {
          try {
            this.start(thread, false, "recovery");
          } catch (error) {
            void this.failUnrecoverableTurn(thread, error).catch(() => undefined);
          }
        });
      }
    }
  }

  private async failUnrecoverableTurn(thread: LocalThread, error: unknown): Promise<void> {
    const turnId = thread.turnId;
    if (turnId) {
      const failure = { code: "DESKTOP_RECOVERY_REFUSED", message: failureMessage(error, "本地轮次无法安全恢复") };
      const interruptedAttemptEpoch = this.journal.latestInterruptedTurnAttemptEpoch(thread.id, turnId);
      try {
        await new StoredRuntimeSession(thread.id, this.journal).transitionAfterTurnAttemptInterruption(
          { turnId, attemptEpoch: interruptedAttemptEpoch },
          { at: new Date().toISOString(), commitId: `${turnId}:recovery-refused` },
          (view) =>
            view.turns[turnId]?.status === "settled"
              ? { replayOf: turnId }
              : SessionKernel.failTurn(view, turnId, failure),
        );
      } catch (transitionError) {
        if (transitionError instanceof RuntimeTurnAttemptOwnershipConflictError) {
          Object.assign(thread, this.store.thread(thread.id));
          return;
        }
        throw transitionError;
      }
    }
    Object.assign(thread, this.store.thread(thread.id));
    thread.status = "error";
    thread.error = failureMessage(error, "本地轮次无法安全恢复");
    this.save(thread);
  }
  getFeedbackTarget(id: string, messageId: string) {
    const thread = this.get(id);
    const message = thread.messages.find((entry) => entry.id === messageId);
    if (message?.role !== "assistant") return null;
    return { providerId: thread.providerId, model: this.store.settings(id).model };
  }
  get(id: string) {
    return this.active.get(id)?.thread ?? this.store.thread(id);
  }
  private metadata(id: string) {
    return this.active.get(id)?.thread ?? this.store.thread(id);
  }
  private save(thread: LocalThread, changePath = false, durationMs?: number, model?: string) {
    void changePath;
    void durationMs;
    void model;
    thread.updatedAt = new Date().toISOString();
    this.store.update(thread.id, {
      title: thread.title,
      workspace: thread.workspace,
      pluginActivations: thread.pluginActivations,
      clientCapabilities: thread.clientCapabilities,
      contextUsage: thread.contextUsage,
      updatedAt: thread.updatedAt,
    });
    this.options.emit({
      type: "thread",
      thread: this.active.has(thread.id) ? thread : this.store.thread(thread.id),
    });
    return thread.updatedAt;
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
    assertDesktopProviderConfig(providerId, config);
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
      interactionBindings: [],
      messages: [],
      branches: [],
      historyCursor: null,
    };
    await this.workspaces.open(thread.workspace);
    this.journal.createSession({
      sessionId: thread.id,
      settings: { providerId, model: config.model, reasoningEffort, authorizationMode },
      createdAt: thread.updatedAt,
    });
    this.store.create({
      id: thread.id,
      title: thread.title,
      workspace: thread.workspace,
      pluginActivations: thread.pluginActivations,
      contextUsage: null,
      updatedAt: thread.updatedAt,
    });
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
      const stored = await storeAttachment(root, filename, bytes);
      try {
        this.metadata(id);
        return stored;
      } catch (error) {
        await rm(root, { recursive: true, force: true });
        throw error;
      }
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
        : this.store.thread(id),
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
    const source = this.store.thread(id);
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
      const createdAt = new Date().toISOString();
      const settings = this.store.settings(source.id);
      this.journal.createSession({
        sessionId: newId,
        settings: {
          providerId: settings.providerId,
          model: settings.model,
          reasoningEffort: settings.reasoningEffort,
          authorizationMode: settings.authorizationMode,
        },
        createdAt,
      });
      this.store.create({
        id: newId,
        title: source.title + " · 分支",
        workspace: source.workspace,
        pluginActivations: source.pluginActivations,
        clientCapabilities: {},
        contextUsage: null,
        updatedAt: createdAt,
      });
      const session = new StoredRuntimeSession(newId, this.journal);
      const turnId = randomUUID();
      const deliveryId = randomUUID();
      await session.transition({ at: createdAt, commitId: `${turnId}:imported` }, (view) =>
        SessionKernel.admitTurn(view, {
          turnId,
          delivery: {
            deliveryId,
            history: importedRuntimeHistory(finalizeInterruptedMessages(messages, "已在原会话结束")) as never,
            parts: [],
            principal: { type: "user", id: "desktop-user" },
            source: { control: "fork" },
          },
        }),
      );
      await session.transition({ at: createdAt, commitId: `${turnId}:completed` }, (view) =>
        SessionKernel.completeTurn(view, turnId),
      );
      return newId;
    } catch (error) {
      try {
        this.store.remove(newId);
      } catch {
        // The Session may not have reached either store before the failure.
      }
      await rm(newRoot, { recursive: true, force: true });
      throw error;
    }
  }
  async changeHistory(
    id: string,
    expectedLeaf: string,
    action: Parameters<NonNullable<DesktopBridge["changeHistory"]>>[2],
    clientCapabilities: LocalClientCapabilities = {},
  ) {
    if (this.closed || this.active.has(id)) throw new Error("当前无法修改会话历史");
    const thread = this.store.thread(id);
    if (thread.status === "waiting" || thread.status === "running") throw new Error("请先结束当前轮次");
    if (thread.messages.at(-1)?.id !== expectedLeaf) throw new Error("会话历史已变化，请重新选择消息");
    const session = new StoredRuntimeSession(id, this.journal);
    const projection = await session.load();
    const select = async (turnId: string | null) => {
      const changeId = `history_${randomUUID()}`;
      await session.transition({ at: new Date().toISOString(), commitId: `${changeId}:settled` }, (view) =>
        SessionKernel.selectHistory(view, changeId, turnId),
      );
    };
    const targetTurn =
      projection.view.turns[action.target] ??
      (projection.view.deliveries[action.target]?.turnId
        ? projection.view.turns[projection.view.deliveries[action.target]!.turnId!]
        : undefined);
    if (action.type === "select") {
      if (!targetTurn) throw new Error("候选回答不存在");
      await select(targetTurn.turnId);
      this.save(this.store.thread(id), true);
      return;
    }
    if (!targetTurn) throw new Error("消息不可编辑或重新生成");
    if (action.type === "edit" && projection.view.deliveries[action.target]?.turnId !== targetTurn.turnId) {
      throw new Error("消息不可编辑或重新生成");
    }
    if (action.type === "regenerate" && projection.view.turns[action.target]?.turnId !== targetTurn.turnId) {
      throw new Error("消息不可编辑或重新生成");
    }
    const targetDelivery =
      "deliveryId" in targetTurn.cause ? projection.view.deliveries[targetTurn.cause.deliveryId] : undefined;
    if (action.type === "regenerate" && !targetDelivery?.parts) throw new Error("重新生成缺少原始用户投递");
    await select(targetTurn.follows);
    const turnId = randomUUID();
    const attemptEpoch = this.store.nextAttemptEpoch(id, turnId);
    const startedAt = new Date().toISOString();
    const settings = this.store.settings(id);
    const deliveryId = randomUUID();
    await session.startTurnAttempt(
      { at: startedAt, commitId: `${turnId}:attempt:${attemptEpoch}:started` },
      {
        turnId,
        attemptEpoch,
        operation: action.type === "edit" ? "delivery" : "regenerate",
        ownerToken: randomUUID(),
        historyRevision: 0,
        settingsRevision: settings.revision,
        nextSettingsRevision: settings.revision,
        workspaceGeneration: canonicalDigest(thread.workspace),
        status: "running",
        startedAt,
      },
      (view) =>
        SessionKernel.admitTurn(view, {
          turnId,
          delivery: {
            deliveryId,
            parts: action.type === "edit" ? runtimeUserParts(action.parts) : targetDelivery!.parts!,
            principal: { type: "user", id: "desktop-user" },
            source: action.type === "edit" ? { channel: "desktop" } : { control: `regenerate:${targetTurn.turnId}` },
          },
        }),
    );
    const next = this.store.thread(id);
    next.contextUsage = null;
    next.clientCapabilities = structuredClone(clientCapabilities);
    this.save(next, true);
    this.start(next, true, action.type === "edit" ? "delivery" : "regenerate", { session, attemptEpoch });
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
  async submitInteractionResponse(id: string, command: LocalInteractionResponseCommand) {
    if (this.closed) throw new Error("本地运行时正在关闭");
    if (this.active.has(id)) throw new Error("会话仍在执行");
    const session = new StoredRuntimeSession(id, this.journal);
    const projection = await session.load();
    const interaction = projection.view.interactions[command.interactionId];
    if (!interaction) throw new Error("Interaction 不存在");
    const turnId =
      "turnId" in interaction.subject
        ? interaction.subject.turnId
        : "callId" in interaction.subject
          ? runtimeCallTurnId(projection.view, interaction.subject.callId)
          : undefined;
    if (!turnId) throw new Error("Interaction 缺少所属 Turn");
    const call = "callId" in interaction.subject ? projection.view.calls[interaction.subject.callId] : undefined;
    const clientOutput =
      call?.executionOwner === "client" && interaction.request.kind !== "approval"
        ? completedClientToolOutput(call, command.value.data)
        : undefined;
    const duplicate = Object.values(projection.view.responses).find(
      (response) =>
        response.interactionId === command.interactionId && response.idempotencyKey === command.idempotencyKey,
    );
    if (duplicate) {
      if (
        duplicate.subjectRevision !== command.subjectRevision ||
        duplicate.valueDigest !== canonicalDigest(command.value ?? null)
      ) {
        throw new Error("idempotency key was reused with a different interaction response");
      }
      return null;
    }
    if (interaction.status !== "open" || interaction.subjectRevision !== command.subjectRevision) {
      throw new RuntimeInteractionResponseStaleError(command.interactionId, command.subjectRevision);
    }
    const settings = this.store.settings(id);
    const attemptEpoch = this.store.nextAttemptEpoch(id, turnId);
    const startedAt = new Date().toISOString();
    const result = await session.respondToInteractionWithTurnAttempt(
      command,
      {
        principal: { type: "user", id: "desktop-user" },
        source: { channel: "desktop" },
      },
      {
        turnId,
        attemptEpoch,
        operation: "interaction-response",
        ownerToken: randomUUID(),
        historyRevision: projection.position,
        settingsRevision: settings.revision,
        nextSettingsRevision: settings.revision,
        workspaceGeneration: canonicalDigest(this.metadata(id).workspace),
        status: "running",
        startedAt,
      },
    );
    if (result.type === "replayed") return null;
    if (call?.executionOwner === "client" && interaction.request.kind !== "approval") {
      if (clientOutput === undefined) throw new Error("客户端工具响应缺少模型可见结果");
      const current = (await session.load()).view;
      const running = Object.values(current.attempts).find(
        (attempt) => attempt.callId === call.callId && attempt.status === "running",
      );
      if (!running) throw new Error("客户端工具缺少 Runtime Attempt");
      const execution = new RuntimeSessionExecution(
        session.forTurnAttempt(turnId, attemptEpoch),
        turnId,
        running.turnAttemptEpoch,
        call.catalogRevision,
        running.policyRevision,
        running.sandboxProfile,
        running.workspaceGeneration,
      );
      await execution.settleCallExecution({
        callId: call.callId,
        outcome: "completed",
        output: clientOutput,
        modelOutput: freezeToolResultOutput(
          call.capability.name === "ask_user"
            ? { type: "text", value: JSON.stringify(clientOutput) }
            : {
                type: "json",
                value: (clientOutput as { readonly data: LocalJsonValue }).data,
              },
        ),
      });
    }
    return this.start(this.store.thread(id), false, "interaction-response", { session, attemptEpoch });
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
    const active = this.active.get(id);
    if (thread.turnId !== expectedTurnId) throw new Error("当前轮次已经变化，请刷新后重试");
    if (thread.status !== "waiting" && (!active || thread.status !== "running" || active.controller.signal.aborted))
      throw new Error("当前轮次已经结束，请作为新消息发送");
    const session = active?.session ?? new StoredRuntimeSession(id, this.journal);
    const result = await session.transition(
      { at: new Date().toISOString(), commitId: `${messageId}:steering-admitted` },
      (view) => {
        return SessionKernel.admitTurnInput(view, {
          turnId: expectedTurnId,
          deliveryId: messageId,
          mode,
          parts: runtimeUserParts(parts),
          principal: { type: "user", id: "desktop-user" },
        });
      },
    );
    Object.assign(thread, this.store.thread(id));
    this.save(thread);
    return {
      admission: result.type === "replayed" ? ("duplicate" as const) : ("accepted" as const),
      turnId: expectedTurnId,
    };
  }
  async setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode) {
    const thread = this.get(id);
    const current = this.store.settings(id);
    if (current.authorizationMode === authorizationMode) return;
    const active = this.active.has(id);
    const session = active || thread.status === "waiting" ? undefined : this.sessions.get(id);
    const revision = this.journal.appendSettings(id, current.revision, { ...current, authorizationMode });
    const updated = { ...thread, authorizationMode };
    Object.assign(thread, updated);
    this.emitSessionSettings(updated, "next-step", revision.toString());
    if (session) {
      this.sessions.delete(id);
      await session.services.close();
    }
  }
  async setModelBinding(id: string, providerId: string, reasoningEffort: ReasoningEffort) {
    const thread = this.get(id);
    const current = this.store.settings(id);
    if (current.providerId === providerId && current.reasoningEffort === reasoningEffort) return;
    const config = await this.options.config(providerId, reasoningEffort, new AbortController().signal);
    assertDesktopProviderConfig(providerId, config);
    const updated = { ...thread, providerId, reasoningEffort };
    if (!this.active.has(id) && thread.status !== "waiting") updated.contextUsage = null;
    const revision = this.journal.appendSettings(id, current.revision, {
      providerId,
      model: config.model,
      reasoningEffort,
      authorizationMode: current.authorizationMode,
    });
    this.save(updated);
    Object.assign(thread, updated);
    this.emitSessionSettings(updated, "next-step", revision.toString());
  }
  private emitSessionSettings(
    thread: Pick<LocalThread, "id" | "providerId" | "reasoningEffort" | "authorizationMode">,
    effectiveAt: "next-step" | "current-step",
    settingsRevision: string,
  ) {
    this.emitStreamChunk(
      thread.id,
      {
        type: "data-session-settings",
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
  private start(
    thread: LocalThread,
    changePath = false,
    operation: "delivery" | "interaction-response" | "regenerate" | "recovery" = "delivery",
    prepared?: PreparedTurnAttempt,
  ) {
    if (this.closed) throw new Error("本地运行时正在关闭");
    thread.status = "running";
    thread.error = null;
    const startedAt = this.save(thread, changePath);
    if (!startedAt) throw new Error("本地轮次缺少开始时间");
    const elapsedMs = startTurnTimer(startedAt);
    const segment = {
      id: randomUUID(),
      initialPage: this.store.thread(thread.id),
      projection: new ActiveStreamProjection(),
      statusFrames: new Map<string, UIMessageChunk>(),
      nextIndex: 0,
    };
    if (!thread.turnId) throw new Error("本地轮次缺少标识");
    const session = prepared?.session ?? new StoredRuntimeSession(thread.id, this.journal);
    const settings = this.store.settings(thread.id);
    const existingTurn = this.store.view(thread.id).turns[thread.turnId];
    const recovery =
      operation === "recovery" && existingTurn?.status === "running"
        ? this.journal.claimRecoveryAttempt({
            sessionId: thread.id,
            turnId: thread.turnId,
            settingsRevision: settings.revision,
            workspaceGeneration: canonicalDigest(thread.workspace),
            startedAt,
          })
        : undefined;
    const attemptEpoch =
      prepared?.attemptEpoch ?? recovery?.attemptEpoch ?? this.store.nextAttemptEpoch(thread.id, thread.turnId);
    const controller = new AbortController();
    let queuedTurn: ClaimedQueuedTurn | null = null;
    const done = Promise.resolve()
      .then(async () => {
        const view = this.store.view(thread.id);
        if (!prepared && view.turns[thread.turnId!] === undefined) {
          const user = [...thread.messages].reverse().find((message) => message.role === "user");
          if (!user) throw new Error("本地轮次缺少用户投递");
          await session.startTurnAttempt(
            { at: startedAt, commitId: `${thread.turnId}:attempt:${attemptEpoch}:started` },
            {
              turnId: thread.turnId!,
              attemptEpoch,
              operation,
              ownerToken: randomUUID(),
              historyRevision: 0,
              settingsRevision: settings.revision,
              nextSettingsRevision: settings.revision,
              workspaceGeneration: canonicalDigest(thread.workspace),
              status: "running",
              startedAt,
            },
            (current) =>
              SessionKernel.admitTurn(current, {
                turnId: thread.turnId!,
                delivery: {
                  deliveryId: user.id,
                  parts: runtimeUserParts(user.parts as LocalUserMessagePart[]),
                  principal: { type: "user", id: "desktop-user" },
                  source: { channel: "desktop" },
                },
              }),
          );
        }
        Object.assign(thread, this.store.thread(thread.id));
        await this.runKernel(
          thread,
          controller,
          elapsedMs,
          session,
          attemptEpoch,
          prepared?.recoveryBoundary ?? recovery?.boundary,
          operation === "recovery" ? (recovery?.boundary.snapshot.execution.operation ?? "delivery") : operation,
        );
        queuedTurn = await this.claimQueuedTurn(thread, session);
      })
      .catch((error) => {
        thread.status = "error";
        thread.error = failureMessage(error, "本地 Runtime Session 执行失败");
        this.save(thread);
      });
    this.active.set(thread.id, { controller, done, thread, segment, session, attemptEpoch });
    void done
      .finally(() => {
        this.active.delete(thread.id);
        this.options.emit({
          type: "stream",
          threadId: thread.id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
        if (queuedTurn && !this.closed) {
          const claimed = queuedTurn;
          queueMicrotask(() => {
            if (this.closed || this.active.has(claimed.thread.id)) return;
            this.start(claimed.thread, false, "delivery", claimed.prepared);
          });
        }
      })
      .catch(() => undefined);
    return segment.id;
  }

  private async claimQueuedTurn(
    completed: LocalThread,
    session: StoredRuntimeSession,
  ): Promise<ClaimedQueuedTurn | null> {
    const projection = await session.load();
    const action = SessionKernel.next(projection.view);
    if (action.type !== "start-turn") return null;
    const turnId = `turn_${canonicalDigest({ sessionId: completed.id, deliveryIds: action.deliveryIds })}`;
    const attemptEpoch = this.store.nextAttemptEpoch(completed.id, turnId);
    const settings = this.store.settings(completed.id);
    const startedAt = new Date().toISOString();
    await session.startTurnAttempt(
      { at: startedAt, commitId: `${turnId}:attempt:${attemptEpoch}:started` },
      {
        turnId,
        attemptEpoch,
        operation: "delivery",
        ownerToken: randomUUID(),
        historyRevision: projection.position,
        settingsRevision: settings.revision,
        nextSettingsRevision: settings.revision,
        workspaceGeneration: canonicalDigest(completed.workspace),
        status: "running",
        startedAt,
      },
      (view) => SessionKernel.claimQueuedTurn(view, { turnId, deliveryIds: action.deliveryIds }),
    );
    const thread = this.store.thread(completed.id);
    thread.contextUsage = null;
    this.save(thread);
    return { thread, prepared: { session, attemptEpoch } };
  }

  private async runKernel(
    thread: LocalThread,
    controller: AbortController,
    elapsedMs: () => number,
    storedSession: StoredRuntimeSession,
    attemptEpoch: number,
    recoveryBoundary?: LocalTurnRecoveryBoundary,
    operation: "delivery" | "interaction-response" | "regenerate" = "delivery",
  ) {
    let host: DesktopKernelHost | undefined;
    let driver: SessionKernelDriver | undefined;
    try {
      let sessionResources = this.sessions.get(thread.id);
      if (!sessionResources) {
        sessionResources = { policy: thread.authorizationMode, services: new SessionServices() };
        this.sessions.set(thread.id, sessionResources);
      }
      host = await DesktopKernelHost.create({
        thread,
        session: storedSession,
        attemptEpoch,
        operation,
        store: this.store,
        journal: this.journal,
        directory: this.options.directory,
        controlDirectories: this.options.controlDirectories,
        workspaces: this.workspaces,
        plugins: this.plugins,
        services: sessionResources.services,
        config: (providerId, reasoningEffort, signal) => this.options.config(providerId, reasoningEffort, signal),
        resolvePlugins: (selection, signal) => this.options.resolvePlugins(selection, signal),
        webSearch: (input, options) => this.options.webSearch(input, options.abortSignal),
        media: (input, signal) => this.options.media(input, signal),
        call: this.options.call,
        signal: controller.signal,
        emit: (chunk, statusKey) => this.emitStreamChunk(thread.id, chunk, statusKey),
        waitForModelRetry: this.options.waitForModelRetry,
        recoveryBoundary,
      });
      driver = new SessionKernelDriver(storedSession, host);
      const result = await driver.run(controller.signal);
      const waiting =
        result.action.type === "wait-interaction" ||
        result.action.type === "wait-client" ||
        result.action.type === "wait-execution";
      this.journal.settlePhysicalTurnAttempt(thread.id, thread.turnId!, attemptEpoch, {
        status: waiting ? "waiting" : "completed",
      });
      Object.assign(thread, this.store.thread(thread.id));
      thread.status = waiting ? "waiting" : "idle";
      thread.error = null;
    } catch (error) {
      const abortKind = desktopRunAbortKind(controller.signal);
      if (thread.turnId) {
        if (abortKind === "user-cancelled") {
          const cancel = driver
            ? driver.cancel(thread.turnId, "user-cancelled")
            : storedSession
                .forTurnAttempt(thread.turnId, attemptEpoch)
                .transition(
                  { at: new Date().toISOString(), commitId: `${thread.turnId}:cancelled-before-driver` },
                  (view) => SessionKernel.cancelTurn(view, thread.turnId!, "user-cancelled"),
                );
          await cancel.catch(() => undefined);
        } else if (abortKind !== "host-shutdown") {
          const failure = {
            code: "DESKTOP_TURN_FAILED",
            message: failureMessage(error, "本地运行失败"),
          };
          const fail = driver
            ? driver.fail(thread.turnId, failure)
            : storedSession
                .forTurnAttempt(thread.turnId, attemptEpoch)
                .transition(
                  { at: new Date().toISOString(), commitId: `${thread.turnId}:failed-before-driver` },
                  (view) => SessionKernel.failTurn(view, thread.turnId!, failure),
                );
          await fail.catch(() => undefined);
        }
      }
      this.journal.settlePhysicalTurnAttempt(thread.id, thread.turnId!, attemptEpoch, {
        status: abortKind === "user-cancelled" ? "cancelled" : abortKind === "host-shutdown" ? "interrupted" : "failed",
        error,
      });
      Object.assign(thread, this.store.thread(thread.id));
      if (abortKind === "host-shutdown") {
        thread.status = "running";
        thread.error = null;
      } else {
        thread.status = abortKind === "user-cancelled" ? "cancelled" : "error";
        thread.error =
          abortKind === "user-cancelled" ? "已停止，磁盘上的修改仍保留" : failureMessage(error, "本地运行失败");
        thread.messages = finalizeInterruptedMessages(thread.messages, thread.error);
      }
    } finally {
      try {
        await host?.[Symbol.asyncDispose]();
      } catch (error) {
        thread.status = "error";
        thread.error = failureMessage(error, "本地运行资源释放失败");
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

  async stop(id: string, kind: "user-cancelled" | "host-shutdown" = "user-cancelled") {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    const drained = session?.services.close();
    const active = this.active.get(id);
    if (active) {
      active.controller.abort(new DesktopRunAbortError(kind));
      await active.done;
      await drained;
      return;
    }
    await drained;
    if (kind === "user-cancelled" && this.metadata(id).status === "waiting") {
      const thread = this.get(id);
      if (!thread.turnId) throw new Error("等待中的 Session 缺少 Turn");
      const turnId = thread.turnId;
      const stored = new StoredRuntimeSession(id, this.journal);
      const boundary = this.journal.latestTurnRecoveryBoundary(id, turnId);
      if (!boundary) throw new Error("等待中的 Turn 缺少 recovery boundary");
      const endedAt = new Date().toISOString();
      await stored.settleTurnAttempt(
        { at: endedAt, commitId: `${turnId}:cancelled-by-user` },
        { turnId, attemptEpoch: boundary.attemptEpoch, status: "cancelled", endedAt },
        (view) => SessionKernel.cancelTurn(view, turnId, "用户停止了等待工具响应的轮次"),
      );
      Object.assign(thread, this.store.thread(id));
      this.save(thread);
    }
  }
  cancelAppCall(id: string, requestId: string) {
    const active = this.appCalls.get(requestId);
    if (active?.id === id) active.controller.abort();
  }
  async callAppTool(id: string, requestId: string, toolCallId: string, name: string, args: Record<string, unknown>) {
    if (this.closed || this.appCalls.has(requestId)) throw new Error("工具请求不可用");
    const thread = this.store.thread(id);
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
    const attachments = attachmentDirectory(this.options.directory, id);
    await this.stop(id);
    const errors: unknown[] = [];
    try {
      this.store.remove(id);
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.workspaces.drain(workspace);
    } catch (error) {
      errors.push(error);
    }
    try {
      await rm(attachments, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "本地会话删除未完整完成");
  }
  async close() {
    this.closed = true;
    for (const call of this.appCalls.values()) call.controller.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, "host-shutdown")));
    await Promise.all([...this.sessions.values()].map((session) => session.services.close()));
    this.sessions.clear();
    await this.workspaces.close();
    this.journal.close();
    this.store.close();
  }
}
