import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { RemoteMediaRequest, RemoteMediaResult } from "@repo/platform-client/tools";
import {
  buildAgentToolRouter,
  buildInstructionPlan,
  prepareTurnInstructions,
  TurnPreparationRejectedError,
  type TurnInstructionSnapshot,
  canonicalDigest,
  compilePermissionProfile,
  createMediaToolManifests,
  createPortableToolRegistry,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  modelAttachmentProjection,
  resolveContextWindow,
  resolveAgentInstructionRole,
  toPersistedTurnPluginSnapshot,
  type AgentPluginContext,
  type AgentToolPort,
  type ContextCompactionEvent,
  type InstructionContributions,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type SessionRuntimeHost,
  type SessionView,
  type TurnRecovery,
  type ModelRetryEvent,
  type ContextProjectionBinding,
  type SessionRuntimeFrozenSettings,
} from "@repo/runtime-core";
import { type UIMessage, type UIMessageChunk } from "ai";

import type { LocalContextUsage, LocalSessionSnapshot } from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { attachmentDirectory } from "./attachments";
import { localExecutionEnvironment, localExecutionTools } from "./execution-tools";
import type { LocalJournal } from "./journal";
import { localModel, type ModelCall } from "./local-model";
import { resolveLocalPlugins } from "./local-plugins";
import { persistRemoteMedia, resolveLocalMediaReferences } from "./media-tools";
import {
  localRecoverySnapshot,
  type LocalRecoveryCapabilities,
  validateLocalRecoverySnapshot,
  restoreLocalRecoverySnapshot,
} from "./recovery-snapshot";
import type { LocalWorkspaces } from "./workspace";

export interface LocalKernelHostInput {
  readonly sessionSnapshot: LocalSessionSnapshot;
  readonly initial: SessionView;
  readonly attemptEpoch: number;
  readonly operation: "delivery" | "regenerate";
  readonly recoveryBoundary?: TurnRecovery<number>;
  readonly preparedCapabilities?: LocalPreparedCapabilities;
  readonly journal: LocalJournal;
  latestSettings(): ReturnType<LocalJournal["settings"]>;
  readonly directory: string;
  readonly controlDirectories: readonly string[];
  readonly workspaces: LocalWorkspaces;
  readonly plugins: {
    load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
  };
  /** The same durable Task/ChildSession port used by every local Session,
   * including Sessions that were themselves spawned as children. */
  readonly delegation: AgentToolPort<Record<string, never>>;
  config(providerId: string, reasoningEffort: ReasoningEffort, signal: AbortSignal): Promise<InferenceConfig>;
  readonly resolvePlugins: Parameters<typeof resolveLocalPlugins>[3];
  readonly webSearch: Parameters<typeof createPortableToolRegistry>[0]["webSearch"];
  media(input: RemoteMediaRequest, signal?: AbortSignal): Promise<RemoteMediaResult>;
  readonly call: ModelCall;
  readonly signal: AbortSignal;
  emit(chunk: UIMessageChunk, statusKey?: string): void;
  onContextUsage(usage: LocalContextUsage): void;
  onAttachedWait?(): void;
  waitForModelRetry?(attempt: number, signal: AbortSignal): Promise<void>;
}

export interface LocalPreparedCapabilities {
  readonly settings: ReturnType<LocalJournal["settings"]>;
  readonly config: InferenceConfig;
  readonly plugins: Awaited<ReturnType<typeof resolveLocalPlugins>>;
  readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
}

export function assertLocalProviderConfig(providerId: string, config: InferenceConfig): void {
  if (!providerId.trim() || !config.providerId.trim() || config.providerId !== providerId || !config.model.trim()) {
    throw new TurnPreparationRejectedError("Local provider capability does not match the selected model binding");
  }
}

function assertFrozenLocalProvider(
  settings: { readonly providerId: string; readonly model: string },
  config: InferenceConfig,
): void {
  assertLocalProviderConfig(settings.providerId, config);
  if (settings.model !== config.model) {
    throw new Error("model settings changed without renewing the admitted provider capability");
  }
}

async function prepareLocalContextFiles(messages: UIMessage[], signal: AbortSignal): Promise<UIMessage[]> {
  const projectParts = async (parts: UIMessage["parts"], role: UIMessage["role"]): Promise<UIMessage["parts"]> =>
    (
      await Promise.all(
        parts.map(async (part): Promise<UIMessage["parts"]> => {
          if (part.type === "steering-message") {
            return [{ ...part, parts: await projectParts(part.parts as UIMessage["parts"], "user") } as typeof part];
          }
          if ((part.type !== "file" && part.type !== "reasoning-file") || part.url.startsWith("data:")) return [part];
          signal.throwIfAborted();
          const path = part.url.startsWith("file:") ? fileURLToPath(part.url) : part.url;
          const reference =
            role === "user" ? [{ type: "text" as const, text: JSON.stringify({ workspace_path: path }) }] : [];
          if (role === "user" && !part.mediaType.startsWith("image/")) return reference;
          const bytes = await readFile(path);
          signal.throwIfAborted();
          return [...reference, { ...part, url: `data:${part.mediaType};base64,${bytes.toString("base64")}` }];
        }),
      )
    ).flat();
  return Promise.all(
    messages.map(async (message) => ({ ...message, parts: await projectParts(message.parts, message.role) })),
  );
}

/** Local transport/effect adapter. It owns no logical lifecycle. */
export class LocalKernelHost implements SessionRuntimeHost {
  readonly #input: LocalKernelHostInput;
  readonly #resources = new AsyncDisposableStack();
  readonly #tools: ReturnType<typeof buildAgentToolRouter>;
  readonly #frozenSettings: SessionRuntimeFrozenSettings;
  readonly #instructionSkills: NonNullable<InstructionContributions["skills"]>;
  #model: ReturnType<typeof localModel>;
  readonly #persistedPlugins: PersistedTurnPluginSnapshot;
  #instructions: string;
  readonly #instructionSnapshot: TurnInstructionSnapshot;
  readonly #workspaceGeneration: string;
  #config: InferenceConfig;
  #settings: ReturnType<LocalJournal["settings"]>;

  private constructor(
    input: LocalKernelHostInput,
    tools: ReturnType<typeof buildAgentToolRouter>,
    frozenSettings: SessionRuntimeFrozenSettings,
    config: InferenceConfig,
    settings: ReturnType<LocalJournal["settings"]>,
    instructions: ReturnType<typeof prepareTurnInstructions>,
    instructionSkills: NonNullable<InstructionContributions["skills"]>,
    recoveryCapabilities: LocalRecoveryCapabilities,
  ) {
    this.#input = input;
    this.#tools = tools;
    this.#frozenSettings = frozenSettings;
    this.#config = config;
    this.#settings = settings;
    this.#instructions = instructions.text;
    this.#instructionSnapshot = instructions.snapshot;
    this.#instructionSkills = instructionSkills;
    this.#model = localModel(config, input.call);
    this.#persistedPlugins = recoveryCapabilities.plugins;
    this.#workspaceGeneration = canonicalDigest(input.sessionSnapshot.workspace);
  }

  static async create(input: LocalKernelHostInput): Promise<LocalKernelHost> {
    if (input.preparedCapabilities && input.recoveryBoundary) {
      throw new Error("Local Host cannot combine fresh admission capabilities with a recovery boundary");
    }
    if (input.recoveryBoundary) restoreLocalRecoverySnapshot(input.sessionSnapshot, input.recoveryBoundary.snapshot);
    const settings = input.recoveryBoundary
      ? input.journal.settings(input.sessionSnapshot.id, input.recoveryBoundary.settingsRevision)
      : (input.preparedCapabilities?.settings ?? input.latestSettings());
    const reasoningEffort = (settings.reasoningEffort ?? "none") as ReasoningEffort;
    const config =
      input.preparedCapabilities?.config ?? (await input.config(settings.providerId, reasoningEffort, input.signal));
    assertFrozenLocalProvider(settings, config);
    const turnId = input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("本地轮次缺少标识");
    const frozenPluginSnapshot = input.journal.turnPluginSnapshot(input.sessionSnapshot.id, turnId);
    const { snapshot, bodies } =
      input.preparedCapabilities?.plugins ??
      (await resolveLocalPlugins(
        input.directory,
        frozenPluginSnapshot,
        input.sessionSnapshot.pluginActivations,
        input.resolvePlugins,
        input.signal,
      ));
    const recoveryCapabilities = { provider: config, plugins: toPersistedTurnPluginSnapshot(snapshot) };
    const admitted = input.preparedCapabilities?.recoverySnapshot ?? input.recoveryBoundary?.snapshot;
    if (admitted) validateLocalRecoverySnapshot(input.sessionSnapshot, admitted, recoveryCapabilities);
    if (!frozenPluginSnapshot)
      input.journal.saveTurnPluginSnapshot({
        sessionId: input.sessionSnapshot.id,
        turnId,
        attemptEpoch: input.attemptEpoch,
        snapshot,
      });
    await using acquired = new AsyncDisposableStack();
    const pluginSet = await input.plugins.load(snapshot, { signal: input.signal } satisfies AgentPluginContext);
    acquired.defer(() => pluginSet.dispose());
    if (pluginSet.skills.some((skill) => !bodies.has(`${skill.pluginId}:${skill.name}`))) {
      throw new Error("本地执行尚未配置插件 Skill asset loader");
    }
    const portable = createPortableToolRegistry({
      resources: acquired,
      delegation: input.delegation,
      webSearch: input.webSearch,
      uiAgent: input.sessionSnapshot.clientCapabilities?.uiAgent === "ui-sdk",
      skillSource: { skills: [...bodies.values()] },
    });
    const attachmentRoot = attachmentDirectory(input.directory, input.sessionSnapshot.id);
    const mediaOwnerRef = (callId: string) =>
      createHash("sha256")
        .update(JSON.stringify([input.sessionSnapshot.id, turnId, callId]))
        .digest("hex");
    const media = createMediaToolManifests({
      generateImages: async (request, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(
          input.sessionSnapshot,
          request.reference_paths,
          ["image/"],
          attachmentRoot,
        );
        const remote = await input.media(
          { tool: "generate_images", ownerRef, input: request, references },
          options.abortSignal,
        );
        return persistRemoteMedia(input.sessionSnapshot, ownerRef, remote, request, options.abortSignal);
      },
      generateVideo: async (request, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(
          input.sessionSnapshot,
          request.reference_paths,
          ["image/", "video/", "audio/"],
          attachmentRoot,
        );
        const remote = await input.media(
          { tool: "generate_video", ownerRef, input: request, references },
          options.abortSignal,
        );
        return persistRemoteMedia(input.sessionSnapshot, ownerRef, remote, request, options.abortSignal);
      },
    });
    const workspacePermission = compilePermissionProfile(":workspace", {
      workspaceRoots: [input.sessionSnapshot.workspace],
    });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const frozenSettings: SessionRuntimeFrozenSettings = {
      authorizationMode: settings.authorizationMode,
      workspacePermissionProfile: workspacePermission.profile,
      fileSystemPolicy: {
        workspaceRoot: "/",
        workingDirectory: input.sessionSnapshot.workspace,
        immutableWriteRoots: [...input.controlDirectories],
      },
    };
    const { environment, executionManifests } = localExecutionTools(
      { workspace: input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
      input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      attachmentRoot,
    );
    const staticManifests = [...portable.manifests, ...media];
    const catalog = buildAgentToolRouter([...staticManifests, ...executionManifests], pluginSet.manifests);
    const initialView = input.initial;
    const instructions = prepareTurnInstructions(
      {
        modelInstructions: config.instructions,
        input: { memories: [], agentRole: resolveAgentInstructionRole(initialView) },
        contributions: { skills: portable.skills },
        environment,
      },
      initialView.turns[turnId]!.startedAt,
      input.recoveryBoundary?.provisional ? undefined : input.recoveryBoundary,
    );
    const host = new LocalKernelHost(
      input,
      catalog,
      frozenSettings,
      config,
      settings,
      instructions,
      portable.skills,
      recoveryCapabilities,
    );
    host.#resources.use(acquired.move());
    return host;
  }

  get expectedBoundary() {
    const value = this.#input.recoveryBoundary;
    return value?.provisional ? undefined : value;
  }

  workspaceDigest() {
    return this.#workspaceGeneration;
  }

  environment(revision: number | undefined) {
    const { authorizationMode } =
      revision === this.#settings.revision
        ? this.#settings
        : this.#input.journal.settings(this.#input.sessionSnapshot.id, revision);
    return localExecutionEnvironment(
      { workspace: this.#input.sessionSnapshot.workspace, authorizationMode },
      {
        id: permissionProfileIdForAuthorizationMode(authorizationMode),
        profile: permissionProfileForAuthorizationMode(
          authorizationMode,
          this.#frozenSettings.workspacePermissionProfile,
        ),
      },
    );
  }

  get currentModel() {
    return {
      model: this.#model,
      modelId: this.#config.model,
      providerId: this.#settings.providerId,
      reasoningEffort: this.#settings.reasoningEffort ?? "none",
      limits: this.#config,
      instructions: this.#instructions,
      settingsRevision: this.#settings.revision,
      authorizationMode: this.#settings.authorizationMode,
    };
  }

  async prepareModel(view: SessionView, revision: number, runSignal: AbortSignal) {
    const cached = this.#input.latestSettings();
    const settings =
      cached.revision === revision ? cached : this.#input.journal.settings(this.#input.sessionSnapshot.id, revision);
    if (
      settings.providerId !== this.#settings.providerId ||
      settings.model !== this.#settings.model ||
      settings.reasoningEffort !== this.#settings.reasoningEffort
    ) {
      const config = await this.#input.config(
        settings.providerId,
        (settings.reasoningEffort ?? "none") as ReasoningEffort,
        runSignal,
      );
      assertFrozenLocalProvider(settings, config);
      this.#config = config;
      this.#model = localModel(this.#config, this.#input.call);
    }
    this.#settings = settings;
    const environment = this.environment(settings.revision);
    this.#instructions = buildInstructionPlan({
      modelInstructions: this.#config.instructions,
      input: { memories: [], agentRole: resolveAgentInstructionRole(view) },
      contributions: { skills: this.#instructionSkills },
      environment,
    }).render(this.#instructionSnapshot);
  }

  loadCheckpoint() {
    return this.#input.journal.contextCheckpoint(this.#input.sessionSnapshot.id);
  }

  fileOptions(signal: AbortSignal) {
    return modelAttachmentProjection(
      (files) => prepareLocalContextFiles(files, signal),
      (ref) => pathToFileURL(ref).href,
    );
  }

  onRetry(event: ModelRetryEvent) {
    this.#input.emit({ type: "data-model-retry", data: event, transient: true } as UIMessageChunk, "model-retry");
  }

  get waitForRetry() {
    return this.#input.waitForModelRetry;
  }

  async observeWorkspace() {
    const { workspaces, sessionSnapshot } = this.#input;
    return (await workspaces.observe(sessionSnapshot.workspace, sessionSnapshot.id)).paths;
  }

  onCompaction(event: ContextCompactionEvent) {
    this.#input.emit(
      { type: "data-context-compaction", data: event, transient: true } as UIMessageChunk,
      "context-compaction",
    );
  }

  onUsage(usedTokens: number, compacted: boolean) {
    this.#input.onContextUsage({
      contextWindow: this.#config.contextWindow,
      autoCompactAt: resolveContextWindow(this.#config).compactAt,
      usedTokens,
      estimated: true,
      compacted,
      categories: [{ id: "conversation", tokens: usedTokens }],
    });
  }

  saveBoundary({ modelRunId, binding }: Parameters<SessionRuntimeHost["saveBoundary"]>[0]) {
    const turnId = this.#input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("Local recovery boundary requires an active Turn");
    const settings = this.#settings;
    this.#input.journal.persistTurnRecoveryBoundary({
      sessionId: this.#input.sessionSnapshot.id,
      turnId,
      attemptEpoch: this.#input.attemptEpoch,
      modelRunId: modelRunId ?? null,
      settingsRevision: settings.revision,
      ...binding,
      snapshot: localRecoverySnapshot(
        this.#input.sessionSnapshot,
        this.#input.operation,
        {
          provider: this.#config,
          plugins: this.#persistedPlugins,
        },
        this.#instructionSnapshot,
      ),
    });
  }

  runReviewCommand(command: string, signal: AbortSignal) {
    return this.#input.workspaces.access(this.#input.sessionSnapshot.workspace, ({ sandbox }) =>
      sandbox.runReviewCommand(command, this.#frozenSettings.workspacePermissionProfile, signal),
    );
  }

  get workspaceAttached() {
    return true;
  }

  attachedWaitStarted(): void {
    this.#input.onAttachedWait?.();
  }

  async park(binding: ContextProjectionBinding) {
    const { journal, attemptEpoch, sessionSnapshot } = this.#input;
    if (journal.loadProjection(sessionSnapshot.id).position !== binding.historyRevision) return false;
    journal.settlePhysicalTurnAttempt(sessionSnapshot.id, sessionSnapshot.turnId!, attemptEpoch, { status: "waiting" });
    return true;
  }

  get frozenSettings() {
    return this.#frozenSettings;
  }

  get frozenCatalog() {
    return this.#tools;
  }

  executionOptions({ callId, messages, signal }: Parameters<SessionRuntimeHost["executionOptions"]>[0]) {
    return {
      abortSignal: signal,
      context: {
        runId: this.#input.sessionSnapshot.turnId,
        attemptEpoch: String(this.#input.attemptEpoch),
        sessionId: this.#input.sessionSnapshot.id,
      },
      messages,
      toolCallId: callId,
    };
  }

  async [Symbol.asyncDispose]() {
    await this.#resources.disposeAsync();
  }
}
