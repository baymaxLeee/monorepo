import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, realpath, rm, stat } from "node:fs/promises";

import {
  ActiveStreamProjection,
  replaySessionAssistant,
  committedSessionChunks,
  sessionTitleChunk,
  bootQueuedOwner,
  turnIdForDelivery,
  SessionRecovery,
  SessionCommands,
  importedSessionHistory,
  importSessionFork,
  createSessionRuntime,
  openSessionCommitPublisher,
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
  AgentTreeController,
  delegatedTaskChildSessionId,
  projectDelegatedTaskStreamFrame,
  type AgentToolPort,
  finalizeInterruptedMessages,
  type WebSearchInput,
  type WebSearchOutput,
  compilePermissionProfile,
  permissionProfileIdForAuthorizationMode,
  canonicalDigest,
  toPersistedTurnPluginSnapshot,
  StoredRuntimeSession,
  RuntimeTurnAttemptOwnershipConflictError,
  TurnServices,
  type InteractionResponseCommand,
  type Principal,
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
  LocalSessionSnapshot,
  LocalUserMessagePart,
} from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { attachmentDirectory, resolveAttachmentReference, selectedWorkspacePath, storeAttachment } from "./attachments";
import {
  assertDesktopProviderConfig,
  DesktopKernelHost,
  type DesktopPreparedCapabilities,
} from "./desktop-kernel-host";
import { LocalJournal, type LocalTurnRecoveryBoundary } from "./journal";
import { resolveDesktopPlugins } from "./local-plugins";
import type { RemoteMediaRequest, RemoteMediaResult } from "./media-tools";
import { desktopRecoverySnapshot, restoreDesktopRecoverySnapshot } from "./recovery-snapshot";
import type { RelayCall } from "./relay-model";
import { projectPendingInputs, DesktopSessionStore } from "./session-store";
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
  sessionSnapshot: LocalSessionSnapshot;
  segment: {
    id: string;
    initialPage: LocalSessionSnapshot;
    projection: ActiveStreamProjection;
    statusFrames: Map<string, UIMessageChunk>;
    nextIndex: number;
  };
  controller: AbortController;
  done: Promise<void>;
  session: StoredRuntimeSession;
  attemptEpoch: number;
}

function newSegment(initialPage: LocalSessionSnapshot): ActiveRun["segment"] {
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
  readonly title?: ReturnType<typeof sessionTitleChunk>;
  readonly session: StoredRuntimeSession;
  readonly attemptEpoch: number;
  readonly recoveryBoundary?: LocalTurnRecoveryBoundary;
  readonly capabilities?: DesktopPreparedCapabilities;
}

interface ClaimedQueuedTurn {
  readonly sessionSnapshot: LocalSessionSnapshot;
  readonly prepared: PreparedTurnAttempt;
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
  private active = new Map<string, ActiveRun>();
  private readonly admissions = new Map<string, Promise<unknown>>();
  private readonly waitingSegments = new Map<string, ActiveRun["segment"]>();
  private readonly delegatedStreams = new Map<string, AbortController>();
  private closed = false;
  private readonly agentTree = this.createAgentTree();
  private readonly startupCleanup: Promise<void>;

  private async runtimeUserParts(id: string, parts: LocalUserMessagePart[]) {
    const { workspace } = this.metadata(id);
    return Promise.all(
      parts.map(async (part) =>
        part.type === "text"
          ? { kind: "text" as const, text: part.text }
          : {
              kind: "file" as const,
              mediaType: part.mediaType,
              filename: part.filename,
              ref: await resolveAttachmentReference({
                attachmentRoot: attachmentDirectory(this.options.directory, id),
                protectedPaths: this.options.controlDirectories,
                ref: part.ref,
                workspace,
              }),
            },
      ),
    );
  }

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
      emit: (event) => {
        const id =
          event.type === "session-updated"
            ? event.sessionSnapshot.id
            : "sessionId" in event
              ? event.sessionId
              : undefined;
        if (id === undefined || this.store.isInteractive(id)) options.emit(event);
      },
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
        for (const sessionId of this.store.workspaceSessionIds(root)) {
          options.emit({ type: "files", sessionId, paths });
        }
      },
    );
    this.plugins = options.pluginLoader ?? new PluginManager();
    const entries = this.store.sessionEntries();
    this.startupCleanup = this.cleanDeletedSessions(entries.filter((entry) => entry.deleted).map((entry) => entry.id));
    for (const { id, deleted } of entries) {
      if (deleted) continue;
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

  private async prepareTurnCapabilities(
    sessionSnapshot: LocalSessionSnapshot,
    settings: ReturnType<LocalJournal["settings"]>,
    operation: "delivery" | "regenerate",
  ): Promise<DesktopPreparedCapabilities> {
    const signal = new AbortController().signal;
    const [config, plugins] = await Promise.all([
      this.options.config(settings.providerId, (settings.reasoningEffort ?? "none") as ReasoningEffort, signal),
      resolveDesktopPlugins(
        this.options.directory,
        null,
        sessionSnapshot.pluginActivations,
        (selection, pluginSignal) => this.options.resolvePlugins(selection, pluginSignal),
        signal,
      ),
    ]);
    assertDesktopProviderConfig(settings.providerId, config);
    if (settings.model !== config.model) {
      throw new Error("model settings changed before the Desktop Turn was admitted");
    }
    return {
      config,
      plugins,
      recoverySnapshot: desktopRecoverySnapshot(sessionSnapshot, settings, operation, {
        provider: config,
        plugins: toPersistedTurnPluginSnapshot(plugins.snapshot),
      }),
    };
  }

  private recoverTurn(sessionSnapshot: LocalSessionSnapshot) {
    if (!sessionSnapshot.turnId || this.closed || this.active.has(sessionSnapshot.id)) return;
    const session = new StoredRuntimeSession(sessionSnapshot.id, this.journal);
    const recovery = this.journal.claimRecoveryAttempt({
      sessionId: sessionSnapshot.id,
      turnId: sessionSnapshot.turnId,
      settingsRevision: this.journal.settings(sessionSnapshot.id).revision,
      workspaceGeneration: canonicalDigest(sessionSnapshot.workspace),
      startedAt: new Date().toISOString(),
    });
    if (recovery.state === "stable") return;
    if (recovery.state === "interrupted") {
      void SessionRecovery.settle(
        session,
        { turnId: sessionSnapshot.turnId, attemptEpoch: recovery.token },
        recovery.settlement,
      )
        .then(() => this.save(this.store.snapshot(sessionSnapshot.id)))
        .catch((error) => {
          if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError))
            this.options.emit({
              type: "runtime-error",
              message: failureMessage(error, "本地轮次恢复失败"),
            });
        });
      return;
    }
    const operation = restoreDesktopRecoverySnapshot(sessionSnapshot, recovery.boundary.snapshot);
    this.start(sessionSnapshot, operation, {
      session,
      attemptEpoch: recovery.token,
      recoveryBoundary: recovery.boundary,
    });
  }

  openDelegatedTaskStream(id: string, taskId: string, parentSessionId = id) {
    let ancestor = parentSessionId;
    const visited = new Set<string>();
    while (ancestor !== id && !visited.has(ancestor)) {
      visited.add(ancestor);
      const parent = this.journal.delegatedParent(ancestor);
      if (!parent) throw new Error("子任务来源不属于当前 Session tree");
      ancestor = parent.sessionId;
    }
    if (ancestor !== id) throw new Error("子任务来源包含循环 Session ownership");
    const childSessionId = delegatedTaskChildSessionId(this.journal.loadProjection(parentSessionId).view, taskId);
    if (!childSessionId) throw new Error("此会话中没有该子任务");
    const subscriptionId = randomUUID();
    const controller = new AbortController();
    const stored = this.store.has(childSessionId);
    const projectionOptions = {
      localWorkspaceRoot: this.store.snapshot(stored ? childSessionId : parentSessionId).workspace,
    };
    const initialFrame = projectDelegatedTaskStreamFrame(
      childSessionId,
      stored ? this.journal.loadProjection(childSessionId) : null,
      projectionOptions,
    );
    if (initialFrame.status === "ended") return { subscriptionId, frame: initialFrame };
    this.delegatedStreams.set(subscriptionId, controller);
    void (async () => {
      try {
        for await (const _line of this.journal.subscribe(childSessionId, initialFrame.cursor, controller.signal)) {
          if (controller.signal.aborted) break;
          const frame = projectDelegatedTaskStreamFrame(
            childSessionId,
            this.journal.loadProjection(childSessionId),
            projectionOptions,
          );
          this.options.emit({
            type: "delegated-task-stream",
            subscriptionId,
            frame,
          });
          if (frame.status === "ended") break;
        }
      } catch (error) {
        if (!controller.signal.aborted)
          this.options.emit({ type: "runtime-error", message: failureMessage(error, "子任务消息流读取失败") });
      } finally {
        if (this.delegatedStreams.get(subscriptionId) === controller) this.delegatedStreams.delete(subscriptionId);
        this.options.emit({ type: "delegated-task-stream", subscriptionId, frame: null });
      }
    })();
    return { subscriptionId, frame: initialFrame };
  }
  closeDelegatedTaskStream(subscriptionId: string) {
    const controller = this.delegatedStreams.get(subscriptionId);
    if (controller) {
      this.delegatedStreams.delete(subscriptionId);
      controller.abort();
    }
  }
  getFeedbackTarget(id: string, messageId: string): Awaited<ReturnType<DesktopBridge["getFeedbackTarget"]>> {
    const { view } = this.journal.loadProjection(id);
    const turn = view.turns[messageId];
    if (!turn || turn.status !== "settled") throw new Error("只能评价此会话中已结束的回复");
    const model = Object.values(view.modelRuns)
      .filter((run) => "turnId" in run.owner && run.owner.turnId === turn.turnId)
      .sort((a, b) => b.introducedAt - a.introducedAt)[0];
    const settings = model && this.journal.settings(id, model.settingsRevision);
    return { turn_id: turn.turnId, provider_id: settings?.providerId ?? null, model: settings?.model ?? null };
  }
  get(id: string) {
    return this.active.get(id)?.sessionSnapshot ?? this.store.snapshot(id);
  }
  private metadata(id: string) {
    return this.active.get(id)?.sessionSnapshot ?? this.store.snapshot(id);
  }
  private save(sessionSnapshot: LocalSessionSnapshot) {
    sessionSnapshot.updatedAt = new Date().toISOString();
    this.store.update(sessionSnapshot.id, {
      workspace: sessionSnapshot.workspace,
      pluginActivations: sessionSnapshot.pluginActivations,
      clientCapabilities: sessionSnapshot.clientCapabilities,
      contextUsage: sessionSnapshot.contextUsage,
      updatedAt: sessionSnapshot.updatedAt,
    });
    const { messages: _messages, branches: _branches, historyCursor: _cursor, ...shell } = sessionSnapshot;
    this.options.emit({ type: "session-updated", sessionSnapshot: shell });
  }
  private emitStreamChunk(sessionId: string, chunk: UIMessageChunk, statusKey?: string) {
    const segment = this.active.get(sessionId)?.segment ?? this.waitingSegments.get(sessionId);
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
      sessionId,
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
    const sessionSnapshot: LocalSessionSnapshot = {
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
    await this.workspaces.open(sessionSnapshot.workspace);
    this.journal.createSession({
      sessionId: sessionSnapshot.id,
      settings: { providerId, model: config.model, reasoningEffort, authorizationMode },
      createdAt: sessionSnapshot.updatedAt,
    });
    this.store.create({
      id: sessionSnapshot.id,
      title: sessionSnapshot.title,
      workspace: sessionSnapshot.workspace,
      pluginActivations: sessionSnapshot.pluginActivations,
      contextUsage: null,
      updatedAt: sessionSnapshot.updatedAt,
    });
    return sessionSnapshot;
  }
  async file(id: string, operation: Record<string, unknown>) {
    const sessionSnapshot = this.metadata(id);
    const profile = compilePermissionProfile(
      permissionProfileIdForAuthorizationMode(sessionSnapshot.authorizationMode),
      {
        workspaceRoots: [sessionSnapshot.workspace],
      },
    ).profile;
    return this.workspaces.access(sessionSnapshot.workspace, (workspace) =>
      workspace.sandbox.file(
        profile,
        operation,
        undefined,
        attachmentDirectory(this.options.directory, sessionSnapshot.id),
      ),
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
    const sessionSnapshot = active?.sessionSnapshot ?? this.store.snapshot(id);
    let segment = active?.segment ?? this.waitingSegments.get(id);
    if (!segment && sessionSnapshot.status === "waiting") {
      segment = newSegment(sessionSnapshot);
      this.waitingSegments.set(id, segment);
    }
    return {
      sessionSnapshot: segment
        ? {
            ...sessionSnapshot,
            messages: segment.initialPage.messages,
            branches: segment.initialPage.branches,
            historyCursor: segment.initialPage.historyCursor,
          }
        : sessionSnapshot,
      segment: segment
        ? {
            id: segment.id,
            chunks: [...segment.projection.snapshot(), ...segment.statusFrames.values()],
            nextIndex: segment.nextIndex,
          }
        : null,
    };
  }
  async forkSession(id: string, target: string) {
    const source = this.store.snapshot(id);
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
        this.journal.deleteSessionTree(newId);
        await this.cleanDeletedSessions([newId]);
      } catch {
        // Fork files can exist before either Session row was created.
        await rm(newRoot, { recursive: true, force: true });
      }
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
      const sessionSnapshot = this.store.snapshot(id);
      if (sessionSnapshot.status === "waiting" || sessionSnapshot.status === "running")
        throw new Error("请先结束当前轮次");
      if (sessionSnapshot.messages.at(-1)?.id !== expectedLeaf) throw new Error("会话历史已变化，请重新选择消息");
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
        this.save(this.store.snapshot(id));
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
      const changeId = `history_${randomUUID()}`;
      const deliveryId = randomUUID();
      const turnId = turnIdForDelivery(id, deliveryId);
      const attemptEpoch = this.journal.nextAttemptEpoch(id, turnId);
      const startedAt = new Date().toISOString();
      const settings = this.journal.settings(id);
      const admittedSnapshot = {
        ...sessionSnapshot,
        clientCapabilities: structuredClone(clientCapabilities),
      };
      const capabilities = await this.prepareTurnCapabilities(
        admittedSnapshot,
        settings,
        action.type === "edit" ? "delivery" : "regenerate",
      );
      const admissionParts =
        action.type === "edit" ? await this.runtimeUserParts(id, action.parts) : targetDelivery!.parts!;
      const admitted = await session.startTurnAttempt(
        { at: startedAt, commitId: `${turnId}:attempt:${attemptEpoch}:started` },
        {
          turnId,
          attemptEpoch,
          operation: action.type === "edit" ? "delivery" : "regenerate",
          ownerToken: randomUUID(),
          historyRevision: projection.position,
          settingsRevision: settings.revision,
          nextSettingsRevision: settings.revision,
          workspaceGeneration: canonicalDigest(sessionSnapshot.workspace),
          recoverySnapshot: capabilities.recoverySnapshot,
          status: "running",
          startedAt,
        },
        (view) =>
          SessionCommands.replaceHistoryAndAdmitTurn(view, {
            changeId,
            selectedTurnId: targetTurn.follows,
            admission: {
              turnId,
              follows: targetTurn.follows,
              delivery: {
                deliveryId,
                parts: admissionParts,
                principal: { type: "user", id: "desktop-user" },
                source:
                  action.type === "edit" ? { channel: "desktop" } : { control: `regenerate:${targetTurn.turnId}` },
              },
            },
          }),
      );
      if (admitted.type !== "committed") throw new Error("本地轮次未创建");
      const next = this.store.snapshot(id, admitted.projection.view);
      next.contextUsage = null;
      next.clientCapabilities = structuredClone(clientCapabilities);
      this.start(next, action.type === "edit" ? "delivery" : "regenerate", {
        session,
        attemptEpoch,
        title: sessionTitleChunk(admitted.projection.view, turnId),
        capabilities,
      });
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
      const turnId = turnIdForDelivery(id, messageId);
      const session = new StoredRuntimeSession(id, this.journal);
      const settings = this.journal.settings(id);
      const attemptEpoch = this.journal.nextAttemptEpoch(id, turnId);
      const startedAt = new Date().toISOString();
      const admittedSnapshot = { ...current, clientCapabilities: structuredClone(clientCapabilities) };
      const capabilities = await this.prepareTurnCapabilities(admittedSnapshot, settings, "delivery");
      const admissionParts = await this.runtimeUserParts(id, parts);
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
          recoverySnapshot: capabilities.recoverySnapshot,
          status: "running",
          startedAt,
        },
        (view) =>
          SessionCommands.admitTurn(view, {
            turnId,
            delivery: {
              deliveryId: messageId,
              parts: admissionParts,
              principal: { type: "user", id: "desktop-user" },
              source: { channel: "desktop" },
            },
          }),
      );
      if (admitted.type !== "committed") throw new Error("本地轮次未创建");
      const sessionSnapshot = this.store.snapshot(id, admitted.projection.view);
      sessionSnapshot.clientCapabilities = structuredClone(clientCapabilities);
      sessionSnapshot.error = null;
      return this.start(sessionSnapshot, "delivery", {
        session,
        attemptEpoch,
        title: sessionTitleChunk(admitted.projection.view, turnId),
        capabilities,
      });
    });
  }
  async submitInteractionResponse(rootSessionId: string, command: LocalInteractionResponseCommand) {
    let ancestor = command.sourceSessionId;
    const visited = new Set<string>();
    while (ancestor !== rootSessionId && !visited.has(ancestor)) {
      visited.add(ancestor);
      const parent = this.journal.delegatedParent(ancestor);
      if (!parent) throw new Error("Interaction 来源不属于当前 Session tree");
      ancestor = parent.sessionId;
    }
    if (ancestor !== rootSessionId) throw new Error("Interaction 来源包含循环 Session ownership");
    await this.respondToInteraction(command.sourceSessionId, command, { type: "user", id: "desktop-user" }, "desktop");
    return null;
  }
  private async respondToInteraction(
    sourceSessionId: string,
    command: InteractionResponseCommand,
    principal: Principal,
    channel = "delegation",
  ) {
    const delivery = { principal, source: { channel } };
    let live = this.active.get(sourceSessionId);
    const session = live?.session ?? new StoredRuntimeSession(sourceSessionId, this.journal);
    if (await session.findInteractionResponseReplay(command, delivery)) return null;
    if (!live) {
      await this.wakeSession(sourceSessionId);
      live = this.active.get(sourceSessionId);
    }
    const view = this.journal.loadProjection(sourceSessionId).view;
    const interaction = view.interactions[command.interactionId];
    const request = interaction?.request;
    if (live) {
      if (
        !interaction ||
        live.controller.signal.aborted ||
        subjectTurn(view, interaction) !== live.sessionSnapshot.turnId
      ) {
        throw new Error("等待此 Interaction 的 Turn 已结束");
      }
      if (request.kind === "network-approval") {
        const attempt = request.networkTarget && view.attempts[request.networkTarget.attemptId];
        if (!attempt || attempt.turnAttemptEpoch !== live.attemptEpoch) {
          throw new Error("等待此网络审批的命令已结束");
        }
      }
      live.sessionSnapshot.status = "waiting";
      await live.session.respondToInteractionWithTurnAttempt(command, delivery, {
        turnId: live.sessionSnapshot.turnId!,
        attemptEpoch: live.attemptEpoch,
      });
      Object.assign(live.sessionSnapshot, this.store.snapshot(sourceSessionId));
      this.save(live.sessionSnapshot);
      return;
    }
    throw new Error(
      request?.kind === "network-approval"
        ? "等待此网络审批的命令已结束"
        : "等待此 Interaction 的 physical owner 尚未恢复",
    );
  }
  async submitRunInput(
    id: string,
    expectedTurnId: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    mode: LocalPendingInput["mode"],
  ): ReturnType<DesktopBridge["submitRunInput"]> {
    if (this.closed) throw new Error("本地运行时正在关闭");
    const sessionSnapshot = this.get(id);
    const active = this.active.get(id);
    if (sessionSnapshot.turnId !== expectedTurnId) throw new Error("当前轮次已经变化，请刷新后重试");
    if (
      sessionSnapshot.status !== "waiting" &&
      (!active || sessionSnapshot.status !== "running" || active.controller.signal.aborted)
    )
      throw new Error("当前轮次已经结束，请作为新消息发送");
    const session = active?.session ?? new StoredRuntimeSession(id, this.journal);
    const admissionParts = await this.runtimeUserParts(id, parts);
    const result = await session.transition(
      { at: new Date().toISOString(), commitId: `${messageId}:steering-admitted` },
      (view) => {
        return SessionCommands.admitTurnInput(view, {
          turnId: expectedTurnId,
          deliveryId: messageId,
          mode,
          parts: admissionParts,
          principal: { type: "user", id: "desktop-user" },
        });
      },
    );
    if (result.type !== "replayed") Object.assign(sessionSnapshot, this.store.snapshot(id, result.projection.view));
    if (mode === "follow-up" && !this.active.has(id)) this.recoverTurn(sessionSnapshot);
    this.save(sessionSnapshot);
    return {
      admission: result.type === "replayed" ? ("duplicate" as const) : ("accepted" as const),
      turnId: expectedTurnId,
    };
  }
  async setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode) {
    const sessionSnapshot = this.get(id);
    const current = this.journal.settings(id);
    if (current.authorizationMode === authorizationMode) return;
    const revision = this.journal.appendSettings(id, current.revision, { ...current, authorizationMode });
    const updated = { ...sessionSnapshot, authorizationMode };
    Object.assign(sessionSnapshot, updated);
    this.emitSessionSettings(updated, "next-step", revision.toString());
  }
  async setModelBinding(id: string, providerId: string, reasoningEffort: ReasoningEffort) {
    const sessionSnapshot = this.get(id);
    const current = this.journal.settings(id);
    if (current.providerId === providerId && current.reasoningEffort === reasoningEffort) return;
    const config = await this.options.config(providerId, reasoningEffort, new AbortController().signal);
    assertDesktopProviderConfig(providerId, config);
    const updated = { ...sessionSnapshot, providerId, reasoningEffort };
    if (!this.active.has(id) && sessionSnapshot.status !== "waiting") updated.contextUsage = null;
    const revision = this.journal.appendSettings(id, current.revision, {
      providerId,
      model: config.model,
      reasoningEffort,
      authorizationMode: current.authorizationMode,
    });
    this.save(updated);
    Object.assign(sessionSnapshot, updated);
    this.emitSessionSettings(updated, "next-step", revision.toString());
  }
  private emitSessionSettings(
    sessionSnapshot: Pick<LocalSessionSnapshot, "id" | "providerId" | "reasoningEffort" | "authorizationMode">,
    effectiveAt: "next-step" | "current-step",
    settingsRevision: string,
  ) {
    this.emitStreamChunk(
      sessionSnapshot.id,
      {
        type: "data-session-settings",
        data: {
          providerId: sessionSnapshot.providerId,
          reasoningEffort: sessionSnapshot.reasoningEffort,
          authorizationMode: sessionSnapshot.authorizationMode,
          settingsRevision,
          effectiveAt,
        },
        transient: true,
      },
      `settings-${effectiveAt}`,
    );
  }
  private start(
    sessionSnapshot: LocalSessionSnapshot,
    operation: "delivery" | "regenerate",
    prepared: PreparedTurnAttempt,
  ) {
    sessionSnapshot.status = "running";
    sessionSnapshot.error = null;
    const suspended = this.waitingSegments.get(sessionSnapshot.id);
    this.waitingSegments.delete(sessionSnapshot.id);
    const segment = suspended ?? newSegment({ ...sessionSnapshot });
    if (!sessionSnapshot.turnId) throw new Error("本地轮次缺少标识");
    const { session, attemptEpoch } = prepared;
    const controller = new AbortController();
    let queuedTurn: ClaimedQueuedTurn | null = null;
    const done = Promise.resolve()
      .then(async () => {
        await this.runKernel(
          sessionSnapshot,
          controller,
          session,
          attemptEpoch,
          prepared.recoveryBoundary,
          operation,
          prepared.capabilities,
        );
        if (!this.closed && desktopRunAbortKind(controller.signal) !== "host-shutdown") {
          queuedTurn = await this.bootDesktopTurn(sessionSnapshot, session);
        }
      })
      .catch((error) => {
        sessionSnapshot.status = "error";
        sessionSnapshot.error = failureMessage(error, "本地 Runtime Session 执行失败");
        this.save(sessionSnapshot);
      });
    this.active.set(sessionSnapshot.id, { controller, done, sessionSnapshot, segment, session, attemptEpoch });
    void done
      .finally(() => {
        this.active.delete(sessionSnapshot.id);
        const parent = this.journal.delegatedParent(sessionSnapshot.id);
        if (parent) this.scheduleTask(parent.sessionId, parent.taskId);
        for (const task of Object.values(this.journal.loadProjection(sessionSnapshot.id).view.tasks)) {
          if (task.status === "ended" && task.kind === "agent") this.scheduleTask(sessionSnapshot.id, task.taskId);
        }
        if (sessionSnapshot.status === "waiting") {
          this.waitingSegments.set(sessionSnapshot.id, segment);
          this.recoverTurn(sessionSnapshot);
          return;
        }
        this.options.emit({
          type: "stream",
          sessionId: sessionSnapshot.id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
        if (queuedTurn) {
          const { sessionSnapshot: next, prepared: owner } = queuedTurn;
          if (this.closed)
            this.journal.settlePhysicalTurnAttempt(next.id, next.turnId!, owner.attemptEpoch, {
              status: "interrupted",
            });
          else this.start(next, "delivery", owner);
        }
      })
      .catch(() => undefined);
    if (!suspended) {
      this.emitStreamChunk(sessionSnapshot.id, { type: "start", messageId: sessionSnapshot.turnId });
      const title = prepared.title;
      if (title && title.data.title === sessionSnapshot.title) this.emitStreamChunk(sessionSnapshot.id, title);
    }
    this.save(sessionSnapshot);
    return segment.id;
  }

  private async bootDesktopTurn(
    completed: LocalSessionSnapshot,
    session: StoredRuntimeSession,
  ): Promise<ClaimedQueuedTurn | null> {
    const settings = this.journal.settings(completed.id);
    let capabilities: DesktopPreparedCapabilities | undefined;
    const admitted = await bootQueuedOwner(session, async () => {
      capabilities = await this.prepareTurnCapabilities(completed, settings, "delivery");
      return {
        ownerToken: randomUUID(),
        settingsRevision: settings.revision,
        workspaceGeneration: canonicalDigest(completed.workspace),
        recoverySnapshot: capabilities.recoverySnapshot,
      };
    });
    if (!admitted) return null;
    if (!capabilities) throw new Error("Desktop queued Turn was admitted without frozen capabilities");
    const { attemptEpoch } = admitted.attempt;
    const sessionSnapshot = this.store.snapshot(completed.id, admitted.projection.view);
    sessionSnapshot.contextUsage = null;
    return {
      sessionSnapshot,
      prepared: {
        session,
        attemptEpoch,
        title: sessionTitleChunk(admitted.projection.view, admitted.attempt.turnId),
        capabilities,
      },
    };
  }

  private delegationPort(
    owner: LocalSessionSnapshot,
    session: StoredRuntimeSession,
    attemptEpoch: number,
  ): AgentToolPort<Record<string, never>> {
    return this.agentTree.tools({ sessionId: owner.id, turnId: owner.turnId!, attemptEpoch }, session);
  }

  private async wakeSession(id: string) {
    if (this.closed || this.active.has(id) || this.admissions.has(id)) return;
    const sessionSnapshot = this.store.snapshot(id);
    const session = new StoredRuntimeSession(id, this.journal);
    if (sessionSnapshot.status === "running" || sessionSnapshot.status === "waiting") this.recoverTurn(sessionSnapshot);
    else {
      const claimed = await this.bootDesktopTurn(sessionSnapshot, session);
      if (claimed && !this.closed) this.start(claimed.sessionSnapshot, "delivery", claimed.prepared);
    }
  }

  private scheduleTask(parentSessionId: string, taskId: string) {
    if (this.closed) return;
    this.agentTree.schedule(parentSessionId, taskId);
  }

  private createAgentTree() {
    return new AgentTreeController({
      open: (id) => new StoredRuntimeSession(id, this.journal),
      parentOf: async (id) => this.journal.delegatedParent(id),
      openChild: async (work) => {
        const parent = this.store.snapshot(work.parentSessionId);
        if (!this.store.has(work.childSessionId)) {
          const settings = this.journal.settings(parent.id);
          const createdAt = new Date().toISOString();
          this.journal.createSession({ sessionId: work.childSessionId, settings, createdAt });
          try {
            this.store.create({
              id: work.childSessionId,
              title: `Subagent · ${parent.title}`,
              workspace: parent.workspace,
              pluginActivations: structuredClone(parent.pluginActivations),
              clientCapabilities: structuredClone(parent.clientCapabilities ?? {}),
              contextUsage: null,
              updatedAt: createdAt,
            });
          } catch (error) {
            this.journal.deleteSessionTree(work.childSessionId);
            throw error;
          }
        }
        return new StoredRuntimeSession(work.childSessionId, this.journal);
      },
      readForkHistory: async (id, position) => {
        const { view } = this.journal.loadProjection(id, position);
        return importedSessionHistory(this.store.snapshot(id, view).messages, id);
      },
      wake: (id) => this.wakeSession(id),
      ...this.cleanupHost(),
      onError: (error) =>
        this.options.emit({ type: "runtime-error", message: failureMessage(error, "子会话调度失败") }),
    });
  }

  private cleanupHost() {
    return {
      findChild: async (id: string) => (this.store.has(id) ? new StoredRuntimeSession(id, this.journal) : null),
      cancelTurn: async (id: string, turnId: string) => {
        if (this.store.snapshot(id).turnId === turnId) await this.stop(id);
      },
    };
  }
  private async runKernel(
    sessionSnapshot: LocalSessionSnapshot,
    controller: AbortController,
    storedSession: StoredRuntimeSession,
    attemptEpoch: number,
    recoveryBoundary?: LocalTurnRecoveryBoundary,
    operation: "delivery" | "regenerate" = "delivery",
    preparedCapabilities?: DesktopPreparedCapabilities,
  ) {
    let host: DesktopKernelHost | undefined;
    const turnServices = new TurnServices();
    const initialProjection = await storedSession.load();
    const commitPublisher = openSessionCommitPublisher({
      session: storedSession,
      initial: initialProjection,
      deliver: (line, view) => {
        if (line.facts.some((f) => f.type === "interaction.opened" || f.type === "interaction.settled")) {
          Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id, view));
          this.save(sessionSnapshot);
        }
        for (const chunk of committedSessionChunks(line, view, sessionSnapshot.id, sessionSnapshot.turnId!, {
          localWorkspaceRoot: sessionSnapshot.workspace,
        })) {
          if (chunk.type === "steering-message")
            sessionSnapshot.pendingInputs = projectPendingInputs(view, sessionSnapshot.turnId ?? undefined);
          this.emitStreamChunk(sessionSnapshot.id, chunk);
        }
      },
    });
    try {
      host = await DesktopKernelHost.create({
        sessionSnapshot,
        session: storedSession,
        commits: commitPublisher,
        attemptEpoch,
        operation,
        journal: this.journal,
        directory: this.options.directory,
        controlDirectories: this.options.controlDirectories,
        workspaces: this.workspaces,
        plugins: this.plugins,
        turnServices,
        delegation: this.delegationPort(sessionSnapshot, storedSession, attemptEpoch),
        config: (providerId, reasoningEffort, signal) => this.options.config(providerId, reasoningEffort, signal),
        resolvePlugins: (selection, signal) => this.options.resolvePlugins(selection, signal),
        webSearch: (input, options) => this.options.webSearch(input, options.abortSignal),
        media: (input, signal) => this.options.media(input, signal),
        call: this.options.call,
        signal: controller.signal,
        emit: (chunk, statusKey) => this.emitStreamChunk(sessionSnapshot.id, chunk, statusKey),
        onAttachedWait: () => {
          Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id));
          this.save(sessionSnapshot);
        },
        waitForModelRetry: this.options.waitForModelRetry,
        recoveryBoundary,
        preparedCapabilities,
      });
      const runtime = createSessionRuntime({
        readExecPolicyRules: () => this.agentTree.readExecPolicyRules(sessionSnapshot.id),
        session: storedSession,
        owner: { turnId: sessionSnapshot.turnId!, attemptEpoch },
        frozenSettings: host.frozenSettings,
        frozenCatalog: host.frozenCatalog,
        modelHost: host,
        executionHost: host,
        lifecycleHost: host,
      });
      const result = await runtime.run(controller.signal).finally(() => runtime[Symbol.asyncDispose]());
      if (result.status === "waiting")
        this.journal.settlePhysicalTurnAttempt(sessionSnapshot.id, sessionSnapshot.turnId!, attemptEpoch, {
          status: "waiting",
        });
      Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id));
      sessionSnapshot.status =
        result.status === "completed"
          ? "idle"
          : result.status === "failed"
            ? "error"
            : result.status === "cancelled"
              ? "cancelled"
              : "waiting";
      sessionSnapshot.error = result.status === "failed" ? result.error.message : null;
    } catch (error) {
      const abortKind = desktopRunAbortKind(controller.signal);
      if (abortKind === "host-shutdown") {
        this.journal.settlePhysicalTurnAttempt(sessionSnapshot.id, sessionSnapshot.turnId!, attemptEpoch, {
          status: "interrupted",
          error,
        });
      } else {
        await settleOwnedTurn(
          storedSession,
          { turnId: sessionSnapshot.turnId!, attemptEpoch },
          abortKind === "user-cancelled"
            ? { status: "cancelled", reason: "user-cancelled" }
            : { status: "failed", error: runtimeErrorInfo(error, "DESKTOP_TURN_FAILED") },
        );
      }
      Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id));
      if (abortKind === "host-shutdown") {
        sessionSnapshot.status = "running";
        sessionSnapshot.error = null;
      } else {
        sessionSnapshot.status = abortKind === "user-cancelled" ? "cancelled" : "error";
        sessionSnapshot.error =
          abortKind === "user-cancelled" ? "已停止，磁盘上的修改仍保留" : failureMessage(error, "本地运行失败");
        sessionSnapshot.messages = finalizeInterruptedMessages(sessionSnapshot.messages, sessionSnapshot.error);
      }
    } finally {
      await commitPublisher.publishedThrough((await storedSession.load()).position).catch((error) => {
        this.options.emit({ type: "runtime-error", message: failureMessage(error, "本地会话投影发布失败") });
      });
      await commitPublisher[Symbol.asyncDispose]();
      try {
        await host?.[Symbol.asyncDispose]();
      } catch (error) {
        sessionSnapshot.status = "error";
        sessionSnapshot.error = failureMessage(error, "本地运行资源释放失败");
      }
      try {
        await turnServices.close();
        const metadata = sessionSnapshot.messages.find((message) => message.id === sessionSnapshot.turnId)?.metadata;
        if (metadata) this.emitStreamChunk(sessionSnapshot.id, { type: "message-metadata", messageMetadata: metadata });
        if (sessionSnapshot.status !== "waiting") this.emitStreamChunk(sessionSnapshot.id, { type: "finish" });
        this.save(sessionSnapshot);
      } catch {
        this.closed = true;
        for (const call of this.appCalls.values()) call.controller.abort();
        this.options.emit({ type: "runtime-error", message: "本地会话记录保存失败；执行已停止，请检查磁盘后重启应用" });
      }
    }
  }

  async stop(id: string, kind: "user-cancelled" | "host-shutdown" = "user-cancelled") {
    await this.admissions.get(id)?.catch(() => undefined);
    const active = this.active.get(id);
    if (active) {
      active.controller.abort(new DesktopRunAbortError(kind));
      await active.done;
      return;
    }
    if (kind === "user-cancelled") {
      const sessionSnapshot = this.get(id);
      const stored = new StoredRuntimeSession(id, this.journal);
      const projection = await stored.load();
      const turnId = projection.view.session.latestTurnId;
      if (!turnId || projection.view.turns[turnId]?.status !== "running") return;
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
      Object.assign(sessionSnapshot, this.store.snapshot(id));
      const segment = this.waitingSegments.get(id);
      this.waitingSegments.delete(id);
      if (segment)
        this.options.emit({
          type: "stream",
          sessionId: id,
          segmentId: segment.id,
          index: segment.nextIndex,
          chunk: null,
        });
      this.save(sessionSnapshot);
      await this.wakeSession(id);
    }
  }
  cancelAppCall(id: string, requestId: string) {
    const active = this.appCalls.get(requestId);
    if (active?.id === id) active.controller.abort();
  }
  async callAppTool(id: string, requestId: string, toolCallId: string, name: string, args: Record<string, unknown>) {
    if (this.closed || this.appCalls.has(requestId)) throw new Error("工具请求不可用");
    const sessionSnapshot = this.store.snapshot(id);
    const receipt = findAppCallback(
      sessionSnapshot.messages.filter((message) => message.role === "assistant").flatMap((message) => message.parts),
      toolCallId,
      name,
    );
    const selection = sessionSnapshot.pluginActivations.filter((p) => p.pluginId === receipt.pluginId);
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
    await finalizeSessionTree(new StoredRuntimeSession(id, this.journal), this.cleanupHost(), "session-deleted");
    await this.stop(id);
    await this.workspaces.drain(workspace);
    const removed = this.journal.deleteSessionTree(id);
    await this.cleanDeletedSessions(removed);
  }

  private async cleanDeletedSessions(ids: string[]) {
    const cleanup = await Promise.allSettled(
      ids.map(async (id) => {
        await rm(attachmentDirectory(this.options.directory, id), { recursive: true, force: true });
        this.store.removeMetadata(id);
      }),
    );
    if (cleanup.some((result) => result.status === "rejected"))
      this.options.emit({ type: "runtime-error", message: "本地会话记录已删除，将在下次启动时继续清理缓存" });
  }
  async close() {
    this.closed = true;
    for (const controller of this.delegatedStreams.values()) controller.abort();
    this.delegatedStreams.clear();
    await Promise.allSettled(this.admissions.values());
    for (const call of this.appCalls.values()) call.controller.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, "host-shutdown")));
    await this.agentTree.close();
    await this.startupCleanup;
    await this.workspaces.close();
    this.journal.close();
    this.store.close();
  }
}
