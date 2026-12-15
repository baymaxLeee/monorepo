import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { cp, realpath, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { RemoteMediaRequest, RemoteMediaResult } from "@repo/platform-client/tools";
import {
  ActiveStreamProjection,
  SessionUIStream,
  runSessionLoop,
  TurnPreparationRejectedError,
  admitTurnOwner,
  type TurnSubmission,
  type TurnRecovery,
  SessionRecovery,
  SessionCommands,
  importedSessionHistory,
  importSessionFork,
  createSessionRuntime,
  TurnAbortError,
  turnAbortKind,
  finalizeSessionTree,
  settleOwnedTurn,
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
  toPersistedTurnPluginSnapshot,
  StoredRuntimeSession,
  RuntimeTurnAttemptOwnershipConflictError,
  type InteractionResponseCommand,
  type Principal,
} from "@repo/runtime-core";
import type { UIMessageChunk } from "ai";
import { z } from "zod";

import type {
  LocalSessionCommands,
  LocalEvent,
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
import { within } from "../sandboxing/path";
import { attachmentDirectory, resolveAttachmentReference, selectedWorkspacePath, storeAttachment } from "./attachments";
import { LocalJournal } from "./journal";
import { assertLocalProviderConfig, LocalKernelHost, type LocalPreparedCapabilities } from "./local-kernel-host";
import type { ModelCall } from "./local-model";
import { resolveLocalPlugins } from "./local-plugins";
import { localRecoverySnapshot } from "./recovery-snapshot";
import { projectPendingInputs, LocalSessionStore } from "./session-store";
import { LocalWorkspaces } from "./workspace";

export interface LocalSessionOptions {
  directory: string;
  principalId: string;
  controlDirectories: string[];
  supervisor: string;
  executable: string;
  fileWorker: string;
  config(providerId: string, reasoningEffort: ReasoningEffort, signal: AbortSignal): Promise<InferenceConfig>;
  resolvePlugins(activations: readonly PluginActivation[], signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot>;
  webSearch(input: WebSearchInput, signal?: AbortSignal): Promise<WebSearchOutput>;
  media(input: RemoteMediaRequest, signal?: AbortSignal): Promise<RemoteMediaResult>;
  call: ModelCall;
  emit(event: LocalEvent): void;
  reportTaskError(
    error: unknown,
    context: { parentSessionId: string; taskId: string; operation: "schedule" | "subscribe" | "recover" | "release" },
  ): void;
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
    stream: SessionUIStream;
    settings: ReturnType<LocalJournal["settings"]>;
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
  readonly recoveryBoundary?: TurnRecovery<number>;
  readonly capabilities?: LocalPreparedCapabilities;
}

function failureMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

export class LocalSessionManager {
  readonly journal: LocalJournal;
  readonly store: LocalSessionStore;
  private readonly plugins: NonNullable<LocalSessionOptions["pluginLoader"]>;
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
    const pendingAdmission = this.admissions.get(id);
    if (pendingAdmission) await pendingAdmission.catch(() => undefined);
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
  constructor(private readonly options: LocalSessionOptions) {
    this.journal = new LocalJournal(options.directory);
    this.store = new LocalSessionStore(this.journal);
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
    const deleted = entries.filter((entry) => entry.deleted).map((entry) => entry.id);
    // A crash before the first commit can leave private attachments without
    // either session row. Inspect only generated session directories at startup.
    const attachments = join(this.options.directory, "attachments");
    if (lstatSync(attachments, { throwIfNoEntry: false })?.isDirectory()) {
      const known = new Set(entries.map(({ id }) => id));
      for (const entry of readdirSync(attachments, { withFileTypes: true })) {
        if (entry.isDirectory() && !known.has(entry.name) && z.uuid().safeParse(entry.name).success)
          deleted.push(entry.name);
      }
    }
    this.startupCleanup = this.cleanDeletedSessions(deleted);
    for (const { id, deleted } of entries) {
      if (deleted) continue;
      queueMicrotask(() => {
        if (this.closed) return;
        for (const task of Object.values(this.journal.loadProjection(id).view.tasks)) {
          if (task.kind === "agent") this.scheduleTask(id, task.taskId);
        }
        void this.wakeSession(id).catch((error) => this.reportSessionError(id, "recover", error));
      });
    }
  }

  private reportSessionError(id: string, operation: "recover" | "release", error: unknown) {
    if (this.closed) return;
    const parent = this.journal.delegatedParent(id);
    if (parent) {
      this.options.reportTaskError(error, { parentSessionId: parent.sessionId, taskId: parent.taskId, operation });
      return;
    }
    const fallback = operation === "recover" ? "本地轮次恢复失败" : "本地运行资源释放失败";
    this.options.emit({ type: "runtime-error", message: failureMessage(error, fallback) });
  }

  private async prepareTurnCapabilities(
    sessionSnapshot: LocalSessionSnapshot,
    settings: ReturnType<LocalJournal["settings"]>,
    operation: "delivery" | "regenerate",
  ): Promise<LocalPreparedCapabilities> {
    const signal = new AbortController().signal;
    // Consume the draft's binding once, even if preparation fails. The gateway
    // checks this binding again on every physical model request.
    const draft = this.journal.draft(sessionSnapshot.id);
    const initial = draft?.modelConfig;
    if (draft) delete draft.modelConfig;
    const [config, plugins] = await Promise.all([
      initial ??
        this.options.config(settings.providerId, (settings.reasoningEffort ?? "none") as ReasoningEffort, signal),
      resolveLocalPlugins(
        this.options.directory,
        null,
        sessionSnapshot.pluginActivations,
        (selection, pluginSignal) => this.options.resolvePlugins(selection, pluginSignal),
        signal,
      ),
    ]);
    assertLocalProviderConfig(settings.providerId, config);
    if (settings.model !== config.model) {
      throw new TurnPreparationRejectedError("model settings changed before the Local Turn was admitted");
    }
    return {
      settings,
      config,
      plugins,
      recoverySnapshot: localRecoverySnapshot(sessionSnapshot, operation, {
        provider: config,
        plugins: toPersistedTurnPluginSnapshot(plugins.snapshot),
      }),
    };
  }

  private async recoverTurn(sessionSnapshot: LocalSessionSnapshot) {
    if (!sessionSnapshot.turnId || this.closed || this.active.has(sessionSnapshot.id)) return;
    const session = new StoredRuntimeSession(sessionSnapshot.id, this.journal);
    const recovery = this.journal.claimRecoveryAttempt({
      sessionId: sessionSnapshot.id,
      turnId: sessionSnapshot.turnId,
      startedAt: new Date().toISOString(),
    });
    if (recovery.state === "stable") return;
    if (recovery.state === "interrupted") {
      await SessionRecovery.settle(
        session,
        { turnId: sessionSnapshot.turnId, attemptEpoch: recovery.token },
        recovery.settlement,
      )
        .then(() => this.save(this.store.snapshot(sessionSnapshot.id)))
        .catch((error) => {
          if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError))
            this.reportSessionError(sessionSnapshot.id, "recover", error);
        });
      return;
    }
    this.start(sessionSnapshot, recovery.boundary.snapshot.execution.operation, {
      session,
      attemptEpoch: recovery.token,
      recoveryBoundary: recovery.boundary,
    });
  }

  openDelegatedTaskStream(
    id: string,
    taskId: string,
    parentSessionId = id,
  ): Awaited<ReturnType<LocalSessionCommands["openDelegatedTaskStream"]>> {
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
          this.options.reportTaskError(error, { parentSessionId, taskId, operation: "subscribe" });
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
  listFeedback(id: string) {
    this.get(id);
    return this.store.listFeedback(id);
  }
  setFeedback(id: string, messageId: string, rating: "up" | "down" | null) {
    const { view } = this.journal.loadProjection(id);
    const turn = view.turns[messageId];
    if (!turn || turn.status !== "settled") throw new Error("只能评价此会话中已结束的回复");
    this.store.setFeedback(id, turn.turnId, rating);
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
    this.publishSession(sessionSnapshot);
  }
  private publishSession(sessionSnapshot: LocalSessionSnapshot) {
    const {
      messages: _messages,
      branches: _branches,
      historyCursor: _cursor,
      interactionBindings: _bindings,
      ...shell
    } = sessionSnapshot;
    this.options.emit({ type: "session-updated", sessionSnapshot: shell });
  }
  private newSegment(initialPage: LocalSessionSnapshot): ActiveRun["segment"] {
    const { id: sessionId, turnId, workspace } = initialPage;
    if (!turnId) throw new Error("Local segment has no Turn");
    const last = initialPage.messages.at(-1);
    if (last?.role === "assistant" && last.id === turnId)
      initialPage = { ...initialPage, messages: initialPage.messages.slice(0, -1) };
    const settings = this.journal.settings(sessionId);
    return {
      id: randomUUID(),
      initialPage,
      settings,
      projection: new ActiveStreamProjection(),
      nextIndex: 0,
      statusFrames: new Map(),
      stream: new SessionUIStream({
        sessionId,
        turnId,
        initialModel: { providerId: settings.providerId, model: settings.model },
        keepOpenWhileWaiting: true,
        localWorkspaceRoot: workspace,
        providerForRevision: (revision) => this.journal.settings(sessionId, revision).providerId,
        resolveUserFileUrl: (part) => (part.ref ? pathToFileURL(part.ref).href : undefined),
        write: (chunk) => this.emitStreamChunk(sessionId, chunk),
      }),
    };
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
    assertLocalProviderConfig(providerId, config);
    const sessionSnapshot: LocalSessionSnapshot = {
      id: randomUUID(),
      mode: "local",
      title: "本地会话",
      workspace: await realpath(workspace),
      providerId,
      model: config.model,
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
    this.store.defer({
      modelConfig: config,
      settings: { providerId, model: config.model, reasoningEffort, authorizationMode },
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
      segment = this.newSegment(sessionSnapshot);
      this.waitingSegments.set(id, segment);
      segment.stream.attach(this.journal.loadProjection(id), sessionSnapshot.turnId!);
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
    const { view } = this.journal.loadProjection(id);
    if (this.closed || this.active.has(id) || Object.values(view.turns).some((turn) => turn.status === "running"))
      throw new Error("请先结束当前轮次");
    const source = this.store.sessionDetails(id, view);
    const newId = randomUUID();
    const oldRoot = attachmentDirectory(this.options.directory, id);
    const newRoot = attachmentDirectory(this.options.directory, newId);
    try {
      const exists = await stat(oldRoot).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return null;
      });
      const history = importedSessionHistory(view, id, {
        through: target,
        localWorkspaceRoot: source.workspace,
        attachmentRef({ ref, url }) {
          const path = ref ?? (url?.startsWith("file:") ? fileURLToPath(url) : undefined);
          if (!path) return;
          if (!exists || !within(oldRoot, path)) throw new Error("分支附件不属于原会话");
          return join(newRoot, relative(oldRoot, path));
        },
      });
      if (history.at(-1)?.role !== "assistant") throw new Error("回答不存在");
      if (exists) await cp(oldRoot, newRoot, { recursive: true, errorOnExist: true, force: false });
      const createdAt = new Date().toISOString();
      const settings = this.journal.settings(source.id);
      this.store.create({
        settings: {
          providerId: settings.providerId,
          model: settings.model,
          reasoningEffort: settings.reasoningEffort,
          authorizationMode: settings.authorizationMode,
        },
        id: newId,
        title: source.title + " · 分支",
        workspace: source.workspace,
        pluginActivations: source.pluginActivations,
        clientCapabilities: {},
        contextUsage: null,
        updatedAt: createdAt,
      });
      const session = new StoredRuntimeSession(newId, this.journal);
      await importSessionFork(session, history, { type: "user", id: this.options.principalId }, createdAt);
      this.publishSession(this.store.snapshot(newId));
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
    action: Parameters<NonNullable<LocalSessionCommands["changeHistory"]>>[2],
    clientCapabilities: LocalClientCapabilities = {},
  ) {
    return this.admit(id, async () => {
      const sessionSnapshot = this.store.snapshot(id);
      if (sessionSnapshot.status === "waiting" || sessionSnapshot.status === "running")
        throw new Error("请先结束当前轮次");
      if (sessionSnapshot.messages.at(-1)?.id !== expectedLeaf) throw new Error("会话历史已变化，请重新选择消息");
      const session = new StoredRuntimeSession(id, this.journal);
      const projection = await session.load();
      if (action.type === "select") {
        const changeId = `history_${randomUUID()}`;
        await session.transition({ at: new Date().toISOString(), commitId: `${changeId}:settled` }, (view) => {
          if (view.position !== projection.position) throw new Error("会话历史已变化，请重新选择消息");
          if (!view.turns[action.target]) throw new Error("候选回答不存在");
          return SessionCommands.selectHistory(view, changeId, action.target);
        });
        this.save(this.store.snapshot(id));
        return;
      }
      return this.submit(session, sessionSnapshot, clientCapabilities, {
        deliveryId: randomUUID(),
        expectedRevision: projection.position,
        operation: action.type === "edit" ? "edit-message" : "regenerate-message",
        messageId: action.target,
        ...(action.type === "edit" ? { parts: await this.runtimeUserParts(id, action.parts) } : {}),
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
      await this.workspaces.open(current.workspace);
      if (current.status === "waiting") throw new Error("请先处理等待中的工具，或停止当前轮次");
      const session = new StoredRuntimeSession(id, this.journal);
      return this.submit(session, current, clientCapabilities, {
        deliveryId: messageId,
        expectedRevision: (await session.load()).position,
        operation: "submit-message",
        parts: await this.runtimeUserParts(id, parts),
      });
    });
  }

  private async submit(
    session: StoredRuntimeSession,
    current: LocalSessionSnapshot,
    clientCapabilities: LocalClientCapabilities,
    request: Omit<TurnSubmission, "principal" | "source">,
  ) {
    const settings = this.journal.settings(session.sessionId);
    const operation = request.operation === "regenerate-message" ? "regenerate" : "delivery";
    const admitted = { ...current, clientCapabilities: structuredClone(clientCapabilities) };
    const capabilities = await this.prepareTurnCapabilities(admitted, settings, operation);
    const claim = await admitTurnOwner(
      session,
      {
        ...request,
        principal: { type: "user", id: this.options.principalId },
        source: { channel: "local" },
      },
      {
        settingsRevision: settings.revision,
        recoverySnapshot: capabilities.recoverySnapshot,
      },
    );
    if (!claim.acquired) return;
    const next = this.store.snapshot(session.sessionId, claim.projection.view);
    if (request.operation !== "submit-message") next.contextUsage = null;
    next.clientCapabilities = admitted.clientCapabilities;
    return this.start(next, operation, {
      session,
      attemptEpoch: claim.attempt.attemptEpoch,
      capabilities,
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
    await this.respondToInteraction(
      command.sourceSessionId,
      command,
      { type: "user", id: this.options.principalId },
      "local",
    );
    return null;
  }
  private async respondToInteraction(
    sourceSessionId: string,
    command: InteractionResponseCommand,
    principal: Principal,
    channel = "delegation",
  ) {
    const delivery = { principal, source: { channel } };
    const live = this.active.get(sourceSessionId);
    const session = live?.session ?? new StoredRuntimeSession(sourceSessionId, this.journal);
    const { wake } = await session.respondToInteraction(command, delivery);
    if (!wake) return;
    const current = this.active.get(sourceSessionId);
    if (current) {
      Object.assign(current.sessionSnapshot, this.store.snapshot(sourceSessionId));
      this.save(current.sessionSnapshot);
    } else await this.wakeSession(sourceSessionId);
  }
  async submitRunInput(
    id: string,
    expectedTurnId: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    mode: LocalPendingInput["mode"],
  ): ReturnType<LocalSessionCommands["submitRunInput"]> {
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
          principal: { type: "user", id: this.options.principalId },
        });
      },
    );
    if (result.type !== "replayed") Object.assign(sessionSnapshot, this.store.snapshot(id, result.projection.view));
    if (mode === "follow-up") await this.wakeSession(id);
    this.save(sessionSnapshot);
    return {
      admission: result.type === "replayed" ? ("duplicate" as const) : ("accepted" as const),
      turnId: expectedTurnId,
    };
  }
  async setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode) {
    const sessionSnapshot = this.get(id);
    if (this.admissions.has(id) && this.journal.draft(id)) throw new Error("正在提交首条消息");
    const current = this.journal.settings(id);
    if (current.authorizationMode === authorizationMode) return;
    const revision = this.journal.appendSettings(id, current.revision, { ...current, authorizationMode });
    const updated = { ...sessionSnapshot, authorizationMode };
    Object.assign(sessionSnapshot, updated);
    this.publishSession(sessionSnapshot);
    this.publishSettings(id, { ...current, authorizationMode, revision });
  }
  async setModelBinding(id: string, providerId: string, reasoningEffort: ReasoningEffort) {
    const sessionSnapshot = this.get(id);
    const current = this.journal.settings(id);
    if (current.providerId === providerId && current.reasoningEffort === reasoningEffort) return;
    const config = await this.options.config(providerId, reasoningEffort, new AbortController().signal);
    assertLocalProviderConfig(providerId, config);
    const updated = { ...sessionSnapshot, providerId, model: config.model, reasoningEffort };
    if (!this.active.has(id) && sessionSnapshot.status !== "waiting") updated.contextUsage = null;
    const settings = {
      providerId,
      model: config.model,
      reasoningEffort,
      authorizationMode: current.authorizationMode,
    };
    const draft = this.journal.draft(id);
    if (draft && this.admissions.has(id)) throw new Error("正在提交首条消息");
    const revision = this.journal.appendSettings(id, current.revision, settings);
    if (draft) draft.modelConfig = config;
    this.save(updated);
    Object.assign(sessionSnapshot, updated);
    this.publishSettings(id, { ...settings, revision });
  }
  private publishSettings(id: string, settings: ReturnType<LocalJournal["settings"]>) {
    const segment = this.active.get(id)?.segment ?? this.waitingSegments.get(id);
    if (!segment) return;
    segment.settings = settings;
    this.emitStreamChunk(
      id,
      SessionUIStream.settingsChunk({ ...settings, reasoningEffort: settings.reasoningEffort ?? "none" }, "next-step"),
    );
  }
  private start(
    sessionSnapshot: LocalSessionSnapshot,
    operation: "delivery" | "regenerate",
    prepared: PreparedTurnAttempt,
  ) {
    if (!prepared.recoveryBoundary) sessionSnapshot.status = "running";
    sessionSnapshot.error = null;
    const suspended = this.waitingSegments.get(sessionSnapshot.id);
    this.waitingSegments.delete(sessionSnapshot.id);
    const segment = suspended ?? this.newSegment({ ...sessionSnapshot });
    if (!sessionSnapshot.turnId) throw new Error("本地轮次缺少标识");
    const { session, attemptEpoch } = prepared;
    const controller = new AbortController();
    const done = Promise.resolve()
      .then(async () => {
        await this.runKernel(
          segment,
          sessionSnapshot,
          controller,
          session,
          attemptEpoch,
          prepared.recoveryBoundary,
          operation,
          prepared.capabilities,
        );
      })
      .catch((error) => {
        sessionSnapshot.status = "error";
        sessionSnapshot.error = failureMessage(error, "本地 Runtime Session 执行失败");
        this.save(sessionSnapshot);
      });
    this.active.set(sessionSnapshot.id, { controller, done, sessionSnapshot, segment, session, attemptEpoch });
    void done
      .finally(async () => {
        this.active.delete(sessionSnapshot.id);
        const parent = this.journal.delegatedParent(sessionSnapshot.id);
        if (parent) this.scheduleTask(parent.sessionId, parent.taskId);
        for (const task of Object.values(this.journal.loadProjection(sessionSnapshot.id).view.tasks)) {
          if (task.status === "ended" && task.kind === "agent") this.scheduleTask(sessionSnapshot.id, task.taskId);
        }
        if (sessionSnapshot.status === "waiting") {
          this.waitingSegments.set(sessionSnapshot.id, segment);
        } else
          this.options.emit({
            type: "stream",
            sessionId: sessionSnapshot.id,
            segmentId: segment.id,
            index: segment.nextIndex,
            chunk: null,
          });
        if (!this.closed && turnAbortKind(controller.signal) !== "host-shutdown")
          await this.wakeSession(sessionSnapshot.id);
      })
      .catch((error) => this.reportSessionError(sessionSnapshot.id, "recover", error));
    this.save(sessionSnapshot);
    return segment.id;
  }

  private delegationPort(
    owner: LocalSessionSnapshot,
    session: StoredRuntimeSession,
    attemptEpoch: number,
  ): AgentToolPort<Record<string, never>> {
    return this.agentTree.tools({ sessionId: owner.id, turnId: owner.turnId!, attemptEpoch }, session);
  }

  private async wakeSession(id: string) {
    if (this.closed || this.active.has(id)) return;
    const pending = this.admissions.get(id);
    if (pending) await pending.catch(() => undefined);
    if (this.closed || this.active.has(id) || this.admissions.has(id)) return;
    return this.admit(id, () => this.serveSession(id));
  }

  private async serveSession(id: string) {
    const session = new StoredRuntimeSession(id, this.journal);
    const admitted = await runSessionLoop(session, {
      resume: (turnId, view) => {
        const current = this.store.snapshot(id, view);
        if (current.turnId !== turnId) throw new Error("Turn snapshot changed before recovery");
        return this.recoverTurn(current);
      },
      prepare: async (view) => {
        const current = this.store.snapshot(id, view);
        const settings = this.journal.settings(id);
        const prepared = await this.prepareTurnCapabilities(current, settings, "delivery");
        return {
          prepared,
          physical: {
            settingsRevision: settings.revision,
            recoverySnapshot: prepared.recoverySnapshot,
          },
        };
      },
    });
    if (!admitted) return;
    const { attempt, prepared: capabilities, projection } = admitted;
    if (this.closed) {
      this.journal.settlePhysicalTurnAttempt(id, attempt.turnId, attempt.attemptEpoch, { status: "interrupted" });
      return;
    }
    const next = this.store.snapshot(id, projection.view);
    next.contextUsage = null;
    this.start(next, "delivery", { session, attemptEpoch: attempt.attemptEpoch, capabilities });
    // The previous stream closed its subscriptions. This delivery has no sending client to open the new segment.
    this.options.emit({ type: "session-changed", sessionId: id });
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
          this.store.create({
            settings,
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
        return importedSessionHistory(view, id);
      },
      wake: (id) => this.wakeSession(id),
      ...this.cleanupHost(),
      onError: (error, work) => this.options.reportTaskError(error, { ...work, operation: "schedule" }),
    });
  }

  private cleanupHost() {
    return {
      findChild: async (id: string) => (this.store.has(id) ? new StoredRuntimeSession(id, this.journal) : null),
      cancelTurn: async (id: string, turnId: string) => {
        if (this.store.snapshot(id).turnId === turnId) await this.stop(id, "user-cancelled", turnId);
      },
    };
  }
  private async runKernel(
    segment: ActiveRun["segment"],
    sessionSnapshot: LocalSessionSnapshot,
    controller: AbortController,
    storedSession: StoredRuntimeSession,
    attemptEpoch: number,
    recoveryBoundary?: TurnRecovery<number>,
    operation: "delivery" | "regenerate" = "delivery",
    preparedCapabilities?: LocalPreparedCapabilities,
  ) {
    const owner = { turnId: sessionSnapshot.turnId!, attemptEpoch };
    const runtime = createSessionRuntime({
      session: storedSession,
      owner,
      readExecPolicyRules: () => this.agentTree.readExecPolicyRules(sessionSnapshot.id),
      stream: segment.stream,
      onCommit: (line, view) => {
        if (line.facts.some((f) => f.type === "interaction.opened" || f.type === "interaction.settled")) {
          Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id, view));
          this.save(sessionSnapshot);
        }
        if (line.facts.some((f) => f.type === "delivery.consumed"))
          sessionSnapshot.pendingInputs = projectPendingInputs(view, owner.turnId);
      },
      open: ({ signal, initial }) =>
        LocalKernelHost.create({
          sessionSnapshot,
          latestSettings: () => segment.settings,
          initial,
          attemptEpoch,
          operation,
          journal: this.journal,
          directory: this.options.directory,
          controlDirectories: this.options.controlDirectories,
          workspaces: this.workspaces,
          plugins: this.plugins,
          delegation: this.delegationPort(sessionSnapshot, storedSession, attemptEpoch),
          config: (providerId, reasoningEffort, signal) => this.options.config(providerId, reasoningEffort, signal),
          resolvePlugins: (selection, signal) => this.options.resolvePlugins(selection, signal),
          webSearch: (input, options) => this.options.webSearch(input, options.abortSignal),
          media: (input, signal) => this.options.media(input, signal),
          call: this.options.call,
          signal,
          emit: (chunk, statusKey) => this.emitStreamChunk(sessionSnapshot.id, chunk, statusKey),
          onContextUsage: (contextUsage) => {
            // A concurrent get or a journal projection reads host metadata from the store.
            this.store.update(sessionSnapshot.id, { contextUsage });
            sessionSnapshot.contextUsage = contextUsage;
            this.emitStreamChunk(
              sessionSnapshot.id,
              { type: "data-context-usage", data: contextUsage, transient: true },
              "context-usage",
            );
          },
          onAttachedWait: () => {
            Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id));
            this.save(sessionSnapshot);
          },
          waitForModelRetry: this.options.waitForModelRetry,
          recoveryBoundary,
          preparedCapabilities,
        }),
      interrupt: (error) =>
        this.journal.settlePhysicalTurnAttempt(sessionSnapshot.id, owner.turnId, attemptEpoch, {
          status: "interrupted",
          error,
        }),
      reportError: (error) => this.reportSessionError(sessionSnapshot.id, "release", error),
    });
    try {
      const result = await runtime.run(controller.signal);
      Object.assign(sessionSnapshot, this.store.snapshot(sessionSnapshot.id, result.view));
      if (result.status === "cancelled" || result.status === "failed") {
        const reason =
          result.status === "cancelled"
            ? "已停止，磁盘上的修改仍保留"
            : (sessionSnapshot.error ?? result.error.message);
        if (result.status === "cancelled") sessionSnapshot.error = reason;
        sessionSnapshot.messages = finalizeInterruptedMessages(sessionSnapshot.messages, reason);
      }
    } finally {
      try {
        this.save(sessionSnapshot);
      } catch {
        this.closed = true;
        for (const call of this.appCalls.values()) call.controller.abort();
        this.options.emit({ type: "runtime-error", message: "本地会话记录保存失败；执行已停止，请检查磁盘后重启应用" });
      }
    }
  }

  async stop(id: string, kind: "user-cancelled" | "host-shutdown" = "user-cancelled", expectedTurnId?: string) {
    while (this.admissions.has(id)) await this.admissions.get(id)!.catch(() => undefined);
    const active = this.active.get(id);
    if (active) {
      if (expectedTurnId && active.sessionSnapshot.turnId !== expectedTurnId)
        throw new Error("当前轮次已经变化，请刷新后重试");
      active.controller.abort(new TurnAbortError(kind));
      await active.done;
      await this.admissions.get(id);
      return;
    }
    if (kind !== "user-cancelled") return;
    await this.admit(id, async () => {
      const sessionSnapshot = this.get(id);
      const stored = new StoredRuntimeSession(id, this.journal);
      const projection = await stored.load();
      const turnId = projection.view.session.latestTurnId;
      if (expectedTurnId && turnId !== expectedTurnId) throw new Error("当前轮次已经变化，请刷新后重试");
      if (!turnId || projection.view.turns[turnId]?.status !== "running") return;
      const segment = this.waitingSegments.get(id);
      await using publisher = segment?.stream.follow(stored, projection, turnId);
      const attemptEpoch = this.journal.requestTurnCancellation(id, turnId);
      const result = await settleOwnedTurn(
        stored,
        { turnId, attemptEpoch },
        { status: "cancelled", reason: "user-cancelled-while-waiting" },
      );
      if (result.type === "replayed") return;
      if (publisher) {
        await publisher.publishedThrough(result.projection.position);
        segment!.stream.finish("cancelled");
      }
      for (const task of Object.values(result.projection.view.tasks)) {
        if (task.status === "ended" && task.kind === "agent") this.scheduleTask(id, task.taskId);
      }
      Object.assign(sessionSnapshot, this.store.snapshot(id));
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
    });
    await this.wakeSession(id);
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
      const { snapshot } = await resolveLocalPlugins(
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
  async discardEmpty(id: string) {
    await this.admissions.get(id)?.catch(() => {});
    if (this.admissions.has(id) || !this.journal.discardEmpty(id)) return false;
    await rm(attachmentDirectory(this.options.directory, id), { recursive: true, force: true });
    return true;
  }

  async remove(id: string) {
    if (await this.discardEmpty(id)) return;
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
    await Promise.allSettled(this.journal.draftIds().map((id) => this.discardEmpty(id)));
    for (const call of this.appCalls.values()) call.controller.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, "host-shutdown")));
    await this.agentTree.close();
    await this.startupCleanup;
    await this.workspaces.close();
    this.journal.close();
  }
}
