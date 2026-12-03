import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, realpath, rm, stat } from "node:fs/promises";

import {
  ActiveStreamProjection,
  replaySessionAssistant,
  committedSessionChunks,
  bootQueuedOwner,
  SessionRecovery,
  SessionCommands,
  importedSessionHistory,
  importSessionFork,
  SessionProgram,
  finalizeSessionTree,
  settleOwnedTurn,
  runtimeErrorInfo,
  subjectTurn,
  findAppCallback,
  callMcpAppTool,
  PluginManager,
  type AgentPluginContext,
  type PluginActivation,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  delegatedTaskControls,
  reconcileTask,
  type DelegationControlPort,
  finalizeInterruptedMessages,
  SessionServices,
  type WebSearchInput,
  type WebSearchOutput,
  compilePermissionProfile,
  permissionProfileIdForAuthorizationMode,
  canonicalDigest,
  StoredRuntimeSession,
  RuntimeTurnAttemptOwnershipConflictError,
} from "@repo/agent-runtime";
import type { UIMessage, UIMessageChunk } from "ai";

import type {
  DesktopBridge,
  DesktopEvent,
  LocalAuthorizationMode,
  LocalClientCapabilities,
  LocalInteractionResponseCommand,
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

function newSegment(initialPage: LocalThread): ActiveRun["segment"] {
  const projection = new ActiveStreamProjection();
  const last = initialPage.messages.at(-1);
  if (last?.role === "assistant" && last.id === initialPage.turnId) {
    for (const chunk of replaySessionAssistant(last)) projection.apply(chunk);
    initialPage = { ...initialPage, messages: initialPage.messages.slice(0, -1) };
  }
  return {
    id: randomUUID(),
    initialPage,
    projection,
    statusFrames: new Map(),
    nextIndex: 0,
  };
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
  private readonly admissions = new Map<string, Promise<unknown>>();
  private readonly waitingSegments = new Map<string, ActiveRun["segment"]>();
  private closed = false;

  private async admit<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("本地运行时正在关闭");
    if (this.active.has(id) || this.admissions.has(id)) throw new Error("当前会话仍在执行");
    const pending = operation();
    this.admissions.set(id, pending);
    try {
      return await pending;
    } finally {
      this.admissions.delete(id);
    }
  }
  private readonly appCalls = new Map<string, { id: string; controller: AbortController }>();
  constructor(private readonly options: DesktopSessionOptions) {
    this.journal = new LocalJournal(options.directory);
    this.store = new DesktopSessionStore(options.directory, this.journal);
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
    for (const id of this.store.sessionIds()) {
      queueMicrotask(() => {
        if (this.closed) return;
        for (const task of Object.values(this.journal.loadProjection(id).view.tasks)) {
          if (task.kind === "agent") this.scheduleTask(id, task.taskId);
        }
        void this.wakeSession(id).catch((error) =>
          this.options.emit({
            type: "runtime-error",
            message: failureMessage(error, "本地轮次恢复失败"),
          }),
        );
      });
    }
  }

  private recoverTurn(thread: LocalThread) {
    if (!thread.turnId || this.closed || this.active.has(thread.id)) return;
    const session = new StoredRuntimeSession(thread.id, this.journal);
    const recovery = this.journal.claimRecoveryAttempt({
      sessionId: thread.id,
      turnId: thread.turnId,
      settingsRevision: this.journal.settings(thread.id).revision,
      workspaceGeneration: canonicalDigest(thread.workspace),
      startedAt: new Date().toISOString(),
    });
    if (recovery.state === "stable") return;
    if (recovery.state === "interrupted") {
      void SessionRecovery.settle(session, { turnId: thread.turnId, attemptEpoch: recovery.token }, recovery.settlement)
        .then(() => this.save(this.store.thread(thread.id)))
        .catch((error) => {
          if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError))
            this.options.emit({
              type: "runtime-error",
              message: failureMessage(error, "本地轮次恢复失败"),
            });
        });
      return;
    }
    this.start(thread, recovery.boundary.snapshot.execution.operation, {
      session,
      attemptEpoch: recovery.token,
      recoveryBoundary: recovery.boundary,
    });
  }

  getFeedbackTarget(id: string, messageId: string) {
    const thread = this.get(id);
    const message = thread.messages.find((entry) => entry.id === messageId);
    if (message?.role !== "assistant") return null;
    return { providerId: thread.providerId, model: this.journal.settings(id).model };
  }
  get(id: string) {
    return this.active.get(id)?.thread ?? this.store.thread(id);
  }
  private metadata(id: string) {
    return this.active.get(id)?.thread ?? this.store.thread(id);
  }
  private save(thread: LocalThread) {
    thread.updatedAt = new Date().toISOString();
    this.store.update(thread.id, {
      title: thread.title,
      workspace: thread.workspace,
      pluginActivations: thread.pluginActivations,
      clientCapabilities: thread.clientCapabilities,
      contextUsage: thread.contextUsage,
      updatedAt: thread.updatedAt,
    });
    const { messages: _messages, branches: _branches, historyCursor: _cursor, ...shell } = thread;
    this.options.emit({ type: "thread", thread: shell });
  }
  private emitStreamChunk(threadId: string, chunk: UIMessageChunk, statusKey?: string) {
    const segment = this.active.get(threadId)?.segment ?? this.waitingSegments.get(threadId);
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
    const thread = active?.thread ?? this.store.thread(id);
    let segment = active?.segment ?? this.waitingSegments.get(id);
    if (!segment && thread.status === "waiting") {
      segment = newSegment(thread);
      this.waitingSegments.set(id, segment);
    }
    return {
      thread: segment
        ? {
            ...thread,
            messages: segment.initialPage.messages,
            branches: segment.initialPage.branches,
            historyCursor: segment.initialPage.historyCursor,
          }
        : thread,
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
      const settings = this.journal.settings(source.id);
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
      await importSessionFork(
        session,
        importedSessionHistory(finalizeInterruptedMessages(messages, "已在原会话结束"), id),
        { type: "user", id: "desktop-user" },
        createdAt,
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
    return this.admit(id, async () => {
      const thread = this.store.thread(id);
      if (thread.status === "waiting" || thread.status === "running") throw new Error("请先结束当前轮次");
      if (thread.messages.at(-1)?.id !== expectedLeaf) throw new Error("会话历史已变化，请重新选择消息");
      const session = new StoredRuntimeSession(id, this.journal);
      const projection = await session.load();
      const select = async (turnId: string | null) => {
        const changeId = `history_${randomUUID()}`;
        await session.transition({ at: new Date().toISOString(), commitId: `${changeId}:settled` }, (view) =>
          SessionCommands.selectHistory(view, changeId, turnId),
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
        this.save(this.store.thread(id));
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
      const attemptEpoch = this.journal.nextAttemptEpoch(id, turnId);
      const startedAt = new Date().toISOString();
      const settings = this.journal.settings(id);
      const deliveryId = randomUUID();
      const admitted = await session.startTurnAttempt(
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
          SessionCommands.admitTurn(view, {
            turnId,
            delivery: {
              deliveryId,
              parts: action.type === "edit" ? runtimeUserParts(action.parts) : targetDelivery!.parts!,
              principal: { type: "user", id: "desktop-user" },
              source: action.type === "edit" ? { channel: "desktop" } : { control: `regenerate:${targetTurn.turnId}` },
            },
          }),
      );
      if (admitted.type !== "committed") throw new Error("本地轮次未创建");
      const next = this.store.thread(id, admitted.projection.view);
      next.contextUsage = null;
      next.clientCapabilities = structuredClone(clientCapabilities);
      this.start(next, action.type === "edit" ? "delivery" : "regenerate", { session, attemptEpoch });
    });
  }
  async send(
    id: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    clientCapabilities: LocalClientCapabilities = {},
  ) {
    return this.admit(id, async () => {
      const current = this.get(id);
      if (current.status === "waiting") throw new Error("请先处理等待中的工具，或停止当前轮次");
      const turnId = randomUUID();
      const session = new StoredRuntimeSession(id, this.journal);
      const settings = this.journal.settings(id);
      const attemptEpoch = this.journal.nextAttemptEpoch(id, turnId);
      const startedAt = new Date().toISOString();
      const admitted = await session.startTurnAttempt(
        { at: startedAt, commitId: `${turnId}:attempt:${attemptEpoch}:started` },
        {
          turnId,
          attemptEpoch,
          operation: "delivery",
          ownerToken: randomUUID(),
          historyRevision: this.journal.loadProjection(id).view.position,
          settingsRevision: settings.revision,
          nextSettingsRevision: settings.revision,
          workspaceGeneration: canonicalDigest(current.workspace),
          status: "running",
          startedAt,
        },
        (view) =>
          SessionCommands.admitTurn(view, {
            turnId,
            delivery: {
              deliveryId: messageId,
              parts: runtimeUserParts(parts),
              principal: { type: "user", id: "desktop-user" },
              source: { channel: "desktop" },
            },
          }),
      );
      if (admitted.type !== "committed") throw new Error("本地轮次未创建");
      const thread = this.store.thread(id, admitted.projection.view);
      thread.clientCapabilities = structuredClone(clientCapabilities);
      thread.error = null;
      if (current.messages.length === 0) thread.title = localUserMessagePreview(parts).slice(0, 80);
      return this.start(thread, "delivery", { session, attemptEpoch });
    });
  }
  async submitInteractionResponse(id: string, command: LocalInteractionResponseCommand) {
    return this.admit(id, async () => {
      const session = new StoredRuntimeSession(id, this.journal);
      const projection = await session.load();
      const interaction = projection.view.interactions[command.interactionId];
      if (!interaction) throw new Error("Interaction 不存在");
      const turnId = subjectTurn(projection.view, interaction);
      if (!turnId) throw new Error("Interaction 缺少所属 Turn");
      const settings = this.journal.settings(id);
      const attemptEpoch = this.journal.nextAttemptEpoch(id, turnId);
      const startedAt = new Date().toISOString();
      const stopObservation = session.observeCommits((commit, view) => {
        for (const chunk of committedSessionChunks(commit, view, turnId)) this.emitStreamChunk(id, chunk);
      });
      try {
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
        if (result.type !== "committed" || !result.settledInteraction) return null;
        return this.start(this.store.thread(id, result.projection.view), "interaction-response", {
          recoveryBoundary: this.journal.latestTurnRecoveryBoundary(id, turnId)!,
          session,
          attemptEpoch,
        });
      } finally {
        stopObservation();
      }
    });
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
        return SessionCommands.admitTurnInput(view, {
          turnId: expectedTurnId,
          deliveryId: messageId,
          mode,
          parts: runtimeUserParts(parts),
          principal: { type: "user", id: "desktop-user" },
        });
      },
    );
    if (result.type !== "replayed") Object.assign(thread, this.store.thread(id, result.projection.view));
    if (mode === "follow-up" && !this.active.has(id)) this.recoverTurn(thread);
    this.save(thread);
    return {
      admission: result.type === "replayed" ? ("duplicate" as const) : ("accepted" as const),
      turnId: expectedTurnId,
    };
  }
  async setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode) {
    const thread = this.get(id);
    const current = this.journal.settings(id);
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
    const current = this.journal.settings(id);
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
    operation: "delivery" | "interaction-response" | "regenerate",
    prepared: PreparedTurnAttempt,
  ) {
    thread.status = "running";
    thread.error = null;
    const suspended = this.waitingSegments.get(thread.id);
    this.waitingSegments.delete(thread.id);
    const segment = suspended ?? newSegment({ ...thread });
    if (!thread.turnId) throw new Error("本地轮次缺少标识");
    const { session, attemptEpoch } = prepared;
    const controller = new AbortController();
    let queuedTurn: ClaimedQueuedTurn | null = null;
    const done = Promise.resolve()
      .then(async () => {
        await this.runKernel(thread, controller, session, attemptEpoch, prepared.recoveryBoundary, operation);
        if (!this.closed && thread.status === "idle") queuedTurn = await this.bootDesktopTurn(thread, session);
      })
      .catch((error) => {
        thread.status = "error";
        thread.error = failureMessage(error, "本地 Runtime Session 执行失败");
        this.save(thread);
      });
    this.active.set(thread.id, { controller, done, thread, segment, session, attemptEpoch });
    if (!suspended) this.emitStreamChunk(thread.id, { type: "start", messageId: thread.turnId });
    this.save(thread);
    void done
      .finally(() => {
        this.active.delete(thread.id);
        const parent = this.journal.delegatedParent(thread.id);
        if (parent) this.scheduleTask(parent.sessionId, parent.taskId);
        for (const task of Object.values(this.journal.loadProjection(thread.id).view.tasks)) {
          if (task.status === "ended" && task.kind === "agent") this.scheduleTask(thread.id, task.taskId);
        }
        if (thread.status === "waiting") {
          this.waitingSegments.set(thread.id, segment);
          this.recoverTurn(thread);
          return;
        }
        this.options.emit({
          type: "stream",
          threadId: thread.id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
        if (queuedTurn) {
          const { thread: next, prepared: owner } = queuedTurn;
          if (this.closed)
            this.journal.settlePhysicalTurnAttempt(next.id, next.turnId!, owner.attemptEpoch, {
              status: "interrupted",
            });
          else this.start(next, "delivery", owner);
        }
      })
      .catch(() => undefined);
    return segment.id;
  }

  private async bootDesktopTurn(
    completed: LocalThread,
    session: StoredRuntimeSession,
  ): Promise<ClaimedQueuedTurn | null> {
    const admitted = await bootQueuedOwner(session, () => ({
      ownerToken: randomUUID(),
      settingsRevision: this.journal.settings(completed.id).revision,
      workspaceGeneration: canonicalDigest(completed.workspace),
    }));
    if (!admitted) return null;
    const { attemptEpoch } = admitted.attempt;
    const thread = this.store.thread(completed.id, admitted.projection.view);
    thread.contextUsage = null;
    return { thread, prepared: { session, attemptEpoch } };
  }

  private delegationPort(
    owner: LocalThread,
    session: StoredRuntimeSession,
    attemptEpoch: number,
  ): DelegationControlPort<Record<string, never>> {
    return delegatedTaskControls(
      { sessionId: owner.id, turnId: owner.turnId!, attemptEpoch },
      {
        kick: ({ parentSessionId, taskId }) => this.scheduleTask(parentSessionId, taskId),
      },
      session,
      {
        parentOf: async (id) => this.journal.delegatedParent(id),
        open: (id) => new StoredRuntimeSession(id, this.journal),
        wake: (id) => this.wakeSession(id),
      },
    );
  }

  private async wakeSession(id: string) {
    if (this.closed || this.active.has(id) || this.admissions.has(id)) return;
    const thread = this.store.thread(id);
    const session = new StoredRuntimeSession(id, this.journal);
    if (thread.status === "running" || thread.status === "waiting") this.recoverTurn(thread);
    else {
      const claimed = await this.bootDesktopTurn(thread, session);
      if (claimed && !this.closed) this.start(claimed.thread, "delivery", claimed.prepared);
    }
  }

  private scheduleTask(parentSessionId: string, taskId: string) {
    if (this.closed) return;
    const session = new StoredRuntimeSession(parentSessionId, this.journal);
    void reconcileTask(session, taskId, {
      openChild: async (work) => {
        const parent = this.store.thread(parentSessionId);
        if (!this.store.has(work.childSessionId)) {
          const settings = this.journal.settings(parent.id);
          const createdAt = new Date().toISOString();
          this.journal.createSession({ sessionId: work.childSessionId, settings, createdAt });
          this.store.create({
            id: work.childSessionId,
            title: `Subagent · ${parent.title}`,
            workspace: parent.workspace,
            pluginActivations: structuredClone(parent.pluginActivations),
            clientCapabilities: structuredClone(parent.clientCapabilities ?? {}),
            contextUsage: null,
            updatedAt: createdAt,
          });
        }
        return new StoredRuntimeSession(work.childSessionId, this.journal);
      },
      readForkHistory: async (id, position) => {
        const { view } = this.journal.loadProjection(id, position);
        return importedSessionHistory(this.store.thread(id, view).messages, id);
      },
      wake: (id) => this.wakeSession(id),
      ...this.cleanupHost(),
    }).catch((error) => this.options.emit({ type: "runtime-error", message: failureMessage(error, "子会话调度失败") }));
  }

  private cleanupHost() {
    return {
      findChild: async (id: string) => (this.store.has(id) ? new StoredRuntimeSession(id, this.journal) : null),
      cancelTurn: async (id: string, turnId: string) => {
        if (this.store.thread(id).turnId === turnId) await this.stop(id);
      },
    };
  }
  private async runKernel(
    thread: LocalThread,
    controller: AbortController,
    storedSession: StoredRuntimeSession,
    attemptEpoch: number,
    recoveryBoundary?: LocalTurnRecoveryBoundary,
    operation: "delivery" | "interaction-response" | "regenerate" = "delivery",
  ) {
    let host: DesktopKernelHost | undefined;

    const stopObservation = storedSession.observeCommits((commit, view) => {
      for (const chunk of committedSessionChunks(commit, view, thread.turnId!)) this.emitStreamChunk(thread.id, chunk);
    });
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
        journal: this.journal,
        directory: this.options.directory,
        controlDirectories: this.options.controlDirectories,
        workspaces: this.workspaces,
        plugins: this.plugins,
        services: sessionResources.services,
        delegation: this.delegationPort(thread, storedSession, attemptEpoch),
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
      const driver = new SessionProgram(storedSession, { turnId: thread.turnId!, attemptEpoch }, host);
      const result = await driver.run(controller.signal);
      if (result.status === "waiting")
        this.journal.settlePhysicalTurnAttempt(thread.id, thread.turnId!, attemptEpoch, { status: "waiting" });
      Object.assign(thread, this.store.thread(thread.id));
      thread.status =
        result.status === "completed"
          ? "idle"
          : result.status === "failed"
            ? "error"
            : result.status === "cancelled"
              ? "cancelled"
              : "waiting";
      thread.error = result.status === "failed" ? result.error.message : null;
    } catch (error) {
      const abortKind = desktopRunAbortKind(controller.signal);
      if (abortKind === "host-shutdown") {
        this.journal.settlePhysicalTurnAttempt(thread.id, thread.turnId!, attemptEpoch, {
          status: "interrupted",
          error,
        });
      } else {
        await settleOwnedTurn(
          storedSession,
          { turnId: thread.turnId!, attemptEpoch },
          abortKind === "user-cancelled"
            ? { status: "cancelled", reason: "user-cancelled" }
            : { status: "failed", error: runtimeErrorInfo(error, "DESKTOP_TURN_FAILED") },
        );
      }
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
      stopObservation();
      try {
        await host?.[Symbol.asyncDispose]();
      } catch (error) {
        thread.status = "error";
        thread.error = failureMessage(error, "本地运行资源释放失败");
      }
      try {
        const metadata = thread.messages.find((message) => message.id === thread.turnId)?.metadata;
        if (metadata) this.emitStreamChunk(thread.id, { type: "message-metadata", messageMetadata: metadata });
        if (thread.status !== "waiting") this.emitStreamChunk(thread.id, { type: "finish" });
        this.save(thread);
      } catch {
        this.closed = true;
        for (const call of this.appCalls.values()) call.controller.abort();
        this.options.emit({ type: "runtime-error", message: "本地会话记录保存失败；执行已停止，请检查磁盘后重启应用" });
      }
    }
  }

  async stop(id: string, kind: "user-cancelled" | "host-shutdown" = "user-cancelled") {
    await this.admissions.get(id)?.catch(() => undefined);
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
      await settleOwnedTurn(
        stored,
        { turnId, attemptEpoch: boundary.attemptEpoch },
        { status: "cancelled", reason: "user-cancelled-while-waiting" },
      );
      for (const task of Object.values((await stored.load()).view.tasks)) {
        if (task.status === "ended" && task.kind === "agent") this.scheduleTask(id, task.taskId);
      }
      Object.assign(thread, this.store.thread(id));
      const segment = this.waitingSegments.get(id);
      this.waitingSegments.delete(id);
      if (segment)
        this.options.emit({
          type: "stream",
          threadId: id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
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
    await finalizeSessionTree(new StoredRuntimeSession(id, this.journal), this.cleanupHost(), "session-deleted");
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
    await Promise.allSettled(this.admissions.values());
    for (const call of this.appCalls.values()) call.controller.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, "host-shutdown")));
    await Promise.all([...this.sessions.values()].map((session) => session.services.close()));
    this.sessions.clear();
    await this.workspaces.close();
    this.journal.close();
    this.store.close();
  }
}
