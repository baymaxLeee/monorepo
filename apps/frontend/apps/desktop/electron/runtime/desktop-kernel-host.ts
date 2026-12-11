import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  callModelRun,
  buildAgentToolRouter,
  buildInstructionPlan,
  prepareTurnInstructions,
  type TurnInstructionSnapshot,
  appendWorkspaceChangeEvent,
  canonicalDigest,
  compilePermissionProfile,
  createMediaToolManifests,
  createModelApprovalReviewer,
  executeSessionModelRun,
  executionPolicyRevision,
  callPolicySettingsRevision,
  createModelStreamRetryPolicy,
  createPortableToolRegistry,
  OperationRegistry,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  projectSessionModelMessages,
  sessionModelHistoryDigest,
  modelAttachmentProjection,
  resolveContextWindow,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  projectModelCatalog,
  restoreTurnToolCatalog,
  resolveAgentInstructionRole,
  runTrackedPolicyReview,
  toPersistedTurnPluginSnapshot,
  type AgentPluginContext,
  type ApprovalReviewRequest,
  type AgentToolPort,
  type ContextCompactionEvent,
  type InstructionContributions,
  type ResolvedPluginSet,
  type TurnServices,
  type ResolvedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type RuntimeModelRunResult,
  type SessionRuntimeExecutionHost,
  type SessionRuntimeFrozenSettings,
  type SessionRuntimeLifecycleHost,
  type SessionRuntimeModelHost,
  type SessionProgramScope,
  type SessionCommitPublisher,
  type StoredRuntimeSession,
} from "@repo/agent-runtime";
import { type ModelMessage, type UIMessage, type UIMessageChunk } from "ai";

import type { LocalSessionSnapshot } from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { attachmentDirectory } from "./attachments";
import { localExecutionEnvironment, localExecutionTools } from "./execution-tools";
import type { LocalJournal, LocalTurnRecoveryBoundary } from "./journal";
import { resolveDesktopPlugins } from "./local-plugins";
import {
  persistRemoteMedia,
  resolveLocalMediaReferences,
  type RemoteMediaRequest,
  type RemoteMediaResult,
} from "./media-tools";
import {
  desktopRecoverySnapshot,
  type DesktopRecoveryCapabilities,
  validateDesktopRecoverySnapshot,
} from "./recovery-snapshot";
import { relayModel, type RelayCall } from "./relay-model";
import type { LocalWorkspaces } from "./workspace";

export interface DesktopKernelHostInput {
  readonly sessionSnapshot: LocalSessionSnapshot;
  readonly session: StoredRuntimeSession;
  readonly commits: SessionCommitPublisher;
  readonly attemptEpoch: number;
  readonly operation: "delivery" | "regenerate";
  readonly recoveryBoundary?: LocalTurnRecoveryBoundary;
  readonly preparedCapabilities?: DesktopPreparedCapabilities;
  readonly journal: LocalJournal;
  readonly directory: string;
  readonly controlDirectories: readonly string[];
  readonly workspaces: LocalWorkspaces;
  readonly plugins: {
    load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
  };
  /** The same durable Task/ChildSession port used by every local Session,
   * including Sessions that were themselves spawned as children. */
  readonly delegation: AgentToolPort<Record<string, never>>;
  readonly turnServices: TurnServices;
  config(providerId: string, reasoningEffort: ReasoningEffort, signal: AbortSignal): Promise<InferenceConfig>;
  readonly resolvePlugins: Parameters<typeof resolveDesktopPlugins>[3];
  readonly webSearch: Parameters<typeof createPortableToolRegistry>[0]["webSearch"];
  media(input: RemoteMediaRequest, signal?: AbortSignal): Promise<RemoteMediaResult>;
  readonly call: RelayCall;
  readonly signal: AbortSignal;
  emit(chunk: UIMessageChunk, statusKey?: string): void;
  onAttachedWait?(): void;
  waitForModelRetry?(attempt: number, signal: AbortSignal): Promise<void>;
}

export interface DesktopPreparedCapabilities {
  readonly config: InferenceConfig;
  readonly plugins: Awaited<ReturnType<typeof resolveDesktopPlugins>>;
  readonly recoverySnapshot: PersistedTurnRecoverySnapshot;
}

export function assertDesktopProviderConfig(providerId: string, config: InferenceConfig): void {
  if (!providerId.trim() || !config.providerId.trim() || config.providerId !== providerId || !config.model.trim()) {
    throw new Error("Desktop provider capability does not match the selected model binding");
  }
}

function assertFrozenDesktopProvider(
  settings: { readonly providerId: string; readonly model: string },
  config: InferenceConfig,
): void {
  assertDesktopProviderConfig(settings.providerId, config);
  if (settings.model !== config.model) {
    throw new Error("model settings changed without renewing the admitted provider capability");
  }
}

async function prepareDesktopContextFiles(messages: UIMessage[], signal: AbortSignal): Promise<UIMessage[]> {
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

/** Desktop transport/effect adapter. It owns no logical lifecycle. */
export class DesktopKernelHost
  implements SessionRuntimeModelHost, SessionRuntimeLifecycleHost, SessionRuntimeExecutionHost, AsyncDisposable
{
  readonly #input: DesktopKernelHostInput;
  readonly #resources = new AsyncDisposableStack();
  readonly #tools: ReturnType<typeof buildAgentToolRouter>;
  readonly #frozenSettings: SessionRuntimeFrozenSettings;
  readonly #instructionSkills: NonNullable<InstructionContributions["skills"]>;
  readonly #reviewerBinding: { model: ReturnType<typeof relayModel> };
  readonly #persistedPlugins: PersistedTurnPluginSnapshot;
  #instructions: string;
  readonly #instructionSnapshot: TurnInstructionSnapshot;
  readonly #workspaceGeneration: string;
  #config: InferenceConfig;
  #preparedSettingsRevision: number;
  #providerBoundaryOrdinal = 0;
  readonly operations: OperationRegistry;

  private constructor(
    input: DesktopKernelHostInput,
    tools: ReturnType<typeof buildAgentToolRouter>,
    frozenSettings: SessionRuntimeFrozenSettings,
    config: InferenceConfig,
    settingsRevision: number,
    instructions: ReturnType<typeof prepareTurnInstructions>,
    instructionSkills: NonNullable<InstructionContributions["skills"]>,
    reviewerBinding: { model: ReturnType<typeof relayModel> },
    recoveryCapabilities: DesktopRecoveryCapabilities,
  ) {
    this.#input = input;
    this.#tools = tools;
    this.#frozenSettings = frozenSettings;
    this.#config = config;
    this.#preparedSettingsRevision = settingsRevision;
    this.#instructions = instructions.text;
    this.#instructionSnapshot = instructions.snapshot;
    this.#instructionSkills = instructionSkills;
    this.#reviewerBinding = reviewerBinding;
    this.#persistedPlugins = recoveryCapabilities.plugins;
    this.#workspaceGeneration = canonicalDigest(input.sessionSnapshot.workspace);
    this.operations = new OperationRegistry(input.sessionSnapshot.id, input.session.operationStore);
  }

  static async create(input: DesktopKernelHostInput): Promise<DesktopKernelHost> {
    const hostRef: { current?: DesktopKernelHost } = {};
    if (input.preparedCapabilities && input.recoveryBoundary) {
      throw new Error("Desktop Host cannot combine fresh admission capabilities with a recovery boundary");
    }
    const settings = input.journal.settings(input.sessionSnapshot.id, input.recoveryBoundary?.settingsRevision);
    const reasoningEffort = (settings.reasoningEffort ?? "none") as ReasoningEffort;
    const config =
      input.preparedCapabilities?.config ?? (await input.config(settings.providerId, reasoningEffort, input.signal));
    assertFrozenDesktopProvider(settings, config);
    const reviewerBinding = { model: relayModel(config, input.call) };
    const turnId = input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("本地轮次缺少标识");
    const frozenPluginSnapshot = input.journal.turnPluginSnapshot(input.sessionSnapshot.id, turnId);
    const { snapshot, bodies } =
      input.preparedCapabilities?.plugins ??
      (await resolveDesktopPlugins(
        input.directory,
        frozenPluginSnapshot,
        input.sessionSnapshot.pluginActivations,
        input.resolvePlugins,
        input.signal,
      ));
    const recoveryCapabilities = { provider: config, plugins: toPersistedTurnPluginSnapshot(snapshot) };
    if (input.preparedCapabilities) {
      validateDesktopRecoverySnapshot(
        input.sessionSnapshot,
        input.preparedCapabilities.recoverySnapshot,
        recoveryCapabilities,
      );
    }
    if (input.recoveryBoundary?.provisional) {
      validateDesktopRecoverySnapshot(input.sessionSnapshot, input.recoveryBoundary.snapshot, recoveryCapabilities);
    }
    const catalogRevision = canonicalDigest(
      snapshot.plugins.map(({ manifest }) => ({
        id: manifest.id,
        version: manifest.version,
        digest: manifest.digest,
        mcpServers: manifest.mcpServers,
        skills: manifest.skills,
      })),
    );
    input.journal.saveTurnPluginSnapshot({
      sessionId: input.sessionSnapshot.id,
      turnId,
      attemptEpoch: input.attemptEpoch,
      catalogRevision,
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
    const services = input.turnServices;
    const frozenSettings: SessionRuntimeFrozenSettings = {
      authorizationMode: settings.authorizationMode,
      workspacePermissionProfile: workspacePermission.profile,
      fileSystemPolicy: {
        workspaceRoot: "/",
        workingDirectory: input.sessionSnapshot.workspace,
        immutableWriteRoots: [...input.controlDirectories],
      },
      approvalReviewer: createModelApprovalReviewer(
        () => reviewerBinding.model,
        (request, invoke) => {
          if (hostRef.current === undefined) throw new Error("Desktop Kernel Host is not ready for policy review");
          return hostRef.current.#runPolicyReviewModel(request, invoke);
        },
        () => input.signal,
      ),
      turnServices: services,
    };
    const { environment, executionManifests } = localExecutionTools(
      { workspace: input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
      input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      attachmentRoot,
    );
    const staticManifests = [...portable.manifests, ...media];
    const catalog = buildAgentToolRouter([...staticManifests, ...executionManifests], pluginSet.manifests);
    const initialView = (await input.session.load()).view;
    const tools =
      input.recoveryBoundary && !input.recoveryBoundary.provisional
        ? await restoreTurnToolCatalog(catalog, initialView, input.recoveryBoundary)
        : catalog;
    const instructions = prepareTurnInstructions(
      {
        modelInstructions: config.instructions,
        input: { memories: [], agentRole: resolveAgentInstructionRole(initialView) },
        contributions: { skills: portable.skills },
        environment,
      },
      initialView.turns[turnId]!.startedAt,
      input.recoveryBoundary,
    );
    const host = new DesktopKernelHost(
      input,
      tools,
      frozenSettings,
      config,
      settings.revision,
      instructions,
      portable.skills,
      reviewerBinding,
      recoveryCapabilities,
    );
    hostRef.current = host;
    host.#resources.use(acquired.move());
    try {
      if (input.recoveryBoundary && !input.recoveryBoundary.provisional)
        host.validateRecoveryBinding(await host.recoveryBinding(input.recoveryBoundary.historyRevision));
      else await host.persistRecoveryBoundary(-1, null);
      return host;
    } catch (error) {
      await host[Symbol.asyncDispose]().catch(() => undefined);
      throw error;
    }
  }

  #callSettings(view: SessionProgramScope["view"], callId?: string) {
    const issuer = callId && callModelRun(view, view.calls[callId]!);
    return this.#input.journal.settings(
      this.#input.sessionSnapshot.id,
      issuer ? view.modelRuns[issuer]!.settingsRevision : this.#preparedSettingsRevision,
    );
  }

  async bindExecution(turnId: string, view: SessionProgramScope["view"], callId?: string) {
    if (turnId !== this.#input.sessionSnapshot.turnId)
      throw new Error("physical Desktop attempt changed Turn identity");
    const settings = this.#input.journal.settings(
      this.#input.sessionSnapshot.id,
      callPolicySettingsRevision(view, callId),
    );
    return {
      catalogRevision:
        (callId && view.calls[callId]?.catalogRevision) || (await projectModelCatalog(this.#tools, view)).digest,
      policyRevision: executionPolicyRevision(this.frozenSettings, settings.authorizationMode),
      sandboxProfile: permissionProfileIdForAuthorizationMode(settings.authorizationMode),
      workspaceGeneration: this.#workspaceGeneration,
      authorizationMode: settings.authorizationMode,
      environment: localExecutionEnvironment(
        { workspace: this.#input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
        {
          id: permissionProfileIdForAuthorizationMode(settings.authorizationMode),
          profile: permissionProfileForAuthorizationMode(
            settings.authorizationMode,
            compilePermissionProfile(":workspace", { workspaceRoots: [this.#input.sessionSnapshot.workspace] }).profile,
          ),
        },
      ),
    };
  }

  async modelTransport(_action: Parameters<SessionRuntimeModelHost["modelTransport"]>[0], scope: SessionProgramScope) {
    const revision =
      _action.type === "resume-model" ? scope.view.modelRuns[_action.modelRunId]!.settingsRevision : undefined;
    const settings = this.#input.journal.settings(this.#input.sessionSnapshot.id, revision);
    const reasoningEffort = (settings.reasoningEffort ?? "none") as ReasoningEffort;
    const runSignal = scope.signal ?? this.#input.signal;
    if (this.#preparedSettingsRevision !== settings.revision) {
      const config = await this.#input.config(settings.providerId, reasoningEffort, runSignal);
      assertFrozenDesktopProvider(settings, config);
      this.#config = config;
      this.#reviewerBinding.model = relayModel(this.#config, this.#input.call);
      this.#preparedSettingsRevision = settings.revision;
      this.#input.emit(
        {
          type: "data-session-settings",
          data: {
            providerId: settings.providerId,
            reasoningEffort,
            authorizationMode: settings.authorizationMode,
            settingsRevision: settings.revision.toString(),
            effectiveAt: "current-step",
          },
          transient: true,
        } as UIMessageChunk,
        "settings-current-step",
      );
    }
    const workspacePermission = compilePermissionProfile(":workspace", {
      workspaceRoots: [this.#input.sessionSnapshot.workspace],
    });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const environment = localExecutionEnvironment(
      { workspace: this.#input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
    );
    const modelCatalog = await projectModelCatalog(this.#tools, scope.view);
    this.#instructions = buildInstructionPlan({
      modelInstructions: this.#config.instructions,
      input: { memories: [], agentRole: resolveAgentInstructionRole(scope.view) },
      contributions: { skills: this.#instructionSkills },
      environment,
    }).render(this.#instructionSnapshot);
    const model = relayModel(this.#config, this.#input.call);
    const retry = createModelStreamRetryPolicy({
      signal: runSignal,
      emit: (event) =>
        this.#input.emit({ type: "data-model-retry", data: event, transient: true } as UIMessageChunk, "model-retry"),
      ...(this.#input.waitForModelRetry
        ? {
            wait: (attempt: number, retrySignal?: AbortSignal) =>
              this.#input.waitForModelRetry!(attempt, retrySignal ?? runSignal),
          }
        : {}),
    });
    let compacted = false;
    const publishContextUsage = (usedTokens: number) => {
      const value = {
        contextWindow: this.#config.contextWindow,
        autoCompactAt: resolveContextWindow(this.#config).compactAt,
        usedTokens,
        estimated: true,
        compacted,
        categories: [{ id: "conversation" as const, tokens: usedTokens }],
      };
      this.#input.sessionSnapshot.contextUsage = value;
      this.#input.emit({ type: "data-context-usage", data: value, transient: true } as UIMessageChunk, "context-usage");
    };
    const stepNumber =
      _action.type === "resume-model" ? (scope.view.modelRuns[_action.modelRunId]?.ordinal ?? 0) : _action.stepNumber;
    return {
      modelId: this.#config.model,
      settingsRevision: settings.revision,
      claim: (modelRunId: string) => this.#claimProviderBoundary(modelRunId),
      context: {
        generation: {
          instructionDigest: canonicalDigest(this.#instructions),
          toolCatalogDigest: modelCatalog.digest,
          workspaceDigest: this.#workspaceGeneration,
          compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
        },
        loadCheckpoint: () => this.#input.journal.contextCheckpoint(this.#input.sessionSnapshot.id),
        model,
        tools: modelCatalog.tools,
        limits: this.#config,
        compactionRetry: retry,
        instructions: this.#instructions,
        fileOptions: modelAttachmentProjection(
          (files) => prepareDesktopContextFiles(files, runSignal),
          (ref) => pathToFileURL(ref).href,
        ),
        onUsage: (tokens: number, applied: boolean) => {
          compacted = applied;
          publishContextUsage(tokens);
        },
        onCompaction: (event: ContextCompactionEvent) =>
          this.#input.emit(
            { type: "data-context-compaction", data: event, transient: true } as UIMessageChunk,
            "context-compaction",
          ),
      },
      invoke: async (
        messages: ModelMessage[],
        signal: AbortSignal,
        onOutput: (chunk: UIMessageChunk) => void,
        inputTokens: number,
      ): Promise<RuntimeModelRunResult> => {
        const workspaceObservation = await this.#input.workspaces.observe(
          this.#input.sessionSnapshot.workspace,
          this.#input.sessionSnapshot.id,
        );
        if (workspaceObservation.paths.length > 0) {
          messages = appendWorkspaceChangeEvent(messages, [...workspaceObservation.paths]);
        }

        const runSignal = signal ?? this.#input.signal;
        const modelRetry = createModelStreamRetryPolicy({
          signal: runSignal,
          emit: (event) =>
            this.#input.emit(
              { type: "data-model-retry", data: event, transient: true } as UIMessageChunk,
              "model-retry",
            ),
          ...(this.#input.waitForModelRetry
            ? {
                wait: (attempt: number, retrySignal?: AbortSignal) =>
                  this.#input.waitForModelRetry!(attempt, retrySignal ?? runSignal),
              }
            : {}),
        });
        return executeSessionModelRun({
          sessionId: this.#input.sessionSnapshot.id,
          turnId: this.#input.sessionSnapshot.turnId!,
          stepNumber,
          messages,
          signal: runSignal,
          publishChunk: this.#input.emit,
          onOutput,
          contextLimits: this.#config,
          inputTokens,
          retry: modelRetry,
          rootOnlyToolNames: modelCatalog.rootOnlyToolNames,
          modelRun: {
            id: "desktop-model-run",
            model,
            tools: modelCatalog.tools,
            activeTools: modelCatalog.activeTools,
            toolOrder: modelCatalog.toolOrder,
            maxRetries: 0,
            instructions: this.#instructions,
          },
          publish: async ({ result, preview, captureError }) => {
            await preview.publish(
              result.toUIMessageStream({
                sendSources: true,
                sendStart: false,
                sendFinish: false,
                generateMessageId: () => this.#input.sessionSnapshot.turnId!,
                onError: (error) => {
                  captureError(error);
                  return error instanceof Error ? error.message : String(error);
                },
              }),
              signal,
            );
          },
        });
      },
    };
  }

  async #claimProviderBoundary(modelRunId: string): Promise<void> {
    await this.persistRecoveryBoundary(this.#providerBoundaryOrdinal++, modelRunId);
  }

  async #runPolicyReviewModel<T extends { readonly usage: unknown }>(
    request: ApprovalReviewRequest,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const { view } = await this.#input.session.load();
    const settings = this.#callSettings(view, request.toolCallId);
    const turnId = this.#input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("Desktop policy review requires an active Turn");
    return runTrackedPolicyReview(
      this.#input.session,
      { turnId, attemptEpoch: this.#input.attemptEpoch },
      {
        request,
        modelId: this.#config.model,
        settingsRevision: settings.revision,
        claim: (modelRunId) => this.#claimProviderBoundary(modelRunId),
        invoke,
      },
    );
  }

  private async recoveryBinding(before?: number) {
    const projection = await this.#input.session.load();
    return {
      sourceHistoryRevision: projection.position,
      sourceHistoryDigest: sessionModelHistoryDigest(projection.view),
      instructionDigest: canonicalDigest(this.#instructions),
      toolCatalogDigest: (await projectModelCatalog(this.#tools, projection.view, before)).digest,
      workspaceDigest: this.#workspaceGeneration,
      compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
      remoteBinding: null,
    } as const;
  }

  private validateRecoveryBinding(binding: Awaited<ReturnType<DesktopKernelHost["recoveryBinding"]>>) {
    const expected = this.#input.recoveryBoundary;
    if (
      expected &&
      (expected.instructionDigest !== binding.instructionDigest ||
        expected.toolCatalogDigest !== binding.toolCatalogDigest ||
        expected.workspaceDigest !== binding.workspaceDigest ||
        expected.compactorVersion !== binding.compactorVersion ||
        (expected.remoteBinding ?? null) !== binding.remoteBinding)
    ) {
      throw new Error("Desktop recovery generation no longer matches its durable boundary");
    }
    const expectedProvider = expected?.snapshot.execution.providerBinding;
    if (
      expectedProvider &&
      (expectedProvider.id !== this.#config.providerId ||
        expectedProvider.model !== this.#config.model ||
        expectedProvider.contextWindow !== this.#config.contextWindow ||
        expectedProvider.maxOutputTokens !== this.#config.maxOutputTokens)
    ) {
      throw new Error("Desktop recovery provider binding changed after admission");
    }
  }

  private async persistRecoveryBoundary(stepIndex: number, modelRunId: string | null): Promise<void> {
    const turnId = this.#input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("Desktop recovery boundary requires an active Turn");
    const binding = await this.recoveryBinding();
    const settings = this.#input.journal.settings(this.#input.sessionSnapshot.id, this.#preparedSettingsRevision);
    this.#input.journal.persistTurnRecoveryBoundary({
      sessionId: this.#input.sessionSnapshot.id,
      turnId,
      attemptEpoch: this.#input.attemptEpoch,
      stepIndex,
      modelRunId,
      settingsRevision: settings.revision,
      historyRevision: binding.sourceHistoryRevision,
      ...binding,
      snapshot: desktopRecoverySnapshot(
        this.#input.sessionSnapshot,
        settings,
        this.#input.operation,
        {
          provider: this.#config,
          plugins: this.#persistedPlugins,
        },
        this.#instructionSnapshot,
      ),
    });
  }

  get workspaceAttached() {
    return true;
  }

  async persistAttachedBoundary(scope: SessionProgramScope): Promise<void> {
    const latestModelRun = Object.values(scope.view.modelRuns)
      .filter((run) => "turnId" in run.owner && run.owner.turnId === this.#input.sessionSnapshot.turnId)
      .sort((left, right) => right.introducedAt - left.introducedAt)[0];
    await this.persistRecoveryBoundary(this.#providerBoundaryOrdinal++, latestModelRun?.modelRunId ?? null);
  }

  attachedWaitStarted(): void {
    this.#input.onAttachedWait?.();
  }

  waitAfter(position: number, signal?: AbortSignal) {
    return this.#input.commits.waitAfter(position, signal);
  }

  publishedThrough(position: number, signal?: AbortSignal) {
    return this.#input.commits.publishedThrough(position, signal);
  }

  get frozenSettings() {
    return this.#frozenSettings;
  }

  get frozenCatalog() {
    return { tools: this.#tools.tools, manifests: this.#tools.manifests };
  }

  async resolveContext(callId: string, scope: SessionProgramScope) {
    const settings = this.#input.journal.settings(
      this.#input.sessionSnapshot.id,
      callPolicySettingsRevision(scope.view, callId),
    );
    const catalog = await projectModelCatalog(this.#tools, scope.view);
    return {
      catalogRevision: catalog.digest,
      messages: await projectSessionModelMessages(
        scope.view,
        modelAttachmentProjection(
          (files) => prepareDesktopContextFiles(files, scope.signal ?? this.#input.signal),
          (ref) => pathToFileURL(ref).href,
        ),
      ),
      policyRevision: executionPolicyRevision(this.frozenSettings, settings.authorizationMode),
      authorizationMode: settings.authorizationMode,
    };
  }

  executionOptions({ callId, messages, signal }: Parameters<SessionRuntimeExecutionHost["executionOptions"]>[0]) {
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
