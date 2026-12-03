import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  callModelRun,
  assertPermittedAction,
  buildAgentToolRouter,
  buildInstructionPlan,
  appendWorkspaceChangeEvent,
  canonicalDigest,
  compilePermissionProfile,
  createMediaToolManifests,
  createModelApprovalReviewer,
  createModelRun,
  createModelStreamRetryPolicy,
  createPortableToolRegistry,
  ExecPolicy,
  freezeProviderOptions,
  providerToolSettlements,
  freezeToolResultOutput,
  isToolOutcome,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  projectSessionModelMessages,
  projectSessionUIMessages,
  resolveContextWindow,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  modelRunOutcome,
  ModelRunPreview,
  restoreToolLoadout,
  runtimeTokenUsage,
  RuntimeContextChangeExecution,
  SessionExecution,
  sandboxDeniedSettlement,
  toolPolicyFromMetadata,
  AtomicToolExecutor,
  type AgentPluginContext,
  type AgentToolManifest,
  type ApprovalReviewRequest,
  type DelegationControlPort,
  type ContextCompactionEvent,
  type ErrorInfo,
  type ExecutionPermit,
  type InstructionContributions,
  type ResolvedPluginSet,
  type SessionServices,
  type ResolvedTurnPluginSnapshot,
  type RuntimeModelRunResult,
  type RuntimeRecordedCall,
  type RuntimeRecordedContent,
  type SessionCallPlan,
  type SessionHostPorts,
  type SessionProgramScope,
  type StoredRuntimeSession,
  type Usage,
} from "@repo/agent-runtime";
import { type ModelMessage, type ToolSet, type UIMessage, type UIMessageChunk } from "ai";

import type { LocalSessionSnapshot } from "../../contracts/bridge.generated";
import type { InferenceConfig, ReasoningEffort } from "../../contracts/inference.generated";
import { attachmentDirectory } from "./attachments";
import { localExecutionTools } from "./execution-tools";
import type { LocalJournal, LocalTurnRecoveryBoundary } from "./journal";
import { resolveDesktopPlugins } from "./local-plugins";
import {
  persistRemoteMedia,
  resolveLocalMediaReferences,
  type RemoteMediaRequest,
  type RemoteMediaResult,
} from "./media-tools";
import { relayModel, type RelayCall } from "./relay-model";
import type { LocalWorkspaces } from "./workspace";

interface ModelStepEvent {
  readonly content: readonly any[];
  readonly finishReason: string;
  readonly response: { readonly id: string };
  readonly usage: unknown;
}

export interface DesktopKernelHostInput {
  readonly sessionSnapshot: LocalSessionSnapshot;
  readonly session: StoredRuntimeSession;
  readonly attemptEpoch: number;
  readonly operation: "delivery" | "interaction-response" | "regenerate";
  readonly recoveryBoundary?: LocalTurnRecoveryBoundary;
  readonly journal: LocalJournal;
  readonly directory: string;
  readonly controlDirectories: readonly string[];
  readonly workspaces: LocalWorkspaces;
  readonly plugins: {
    load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
  };
  readonly services: SessionServices;
  /** The same durable Task/ChildSession port used by every local Session,
   * including Sessions that were themselves spawned as children. */
  readonly delegation: DelegationControlPort<Record<string, never>>;
  config(providerId: string, reasoningEffort: ReasoningEffort, signal: AbortSignal): Promise<InferenceConfig>;
  readonly resolvePlugins: Parameters<typeof resolveDesktopPlugins>[3];
  readonly webSearch: Parameters<typeof createPortableToolRegistry>[0]["webSearch"];
  media(input: RemoteMediaRequest, signal?: AbortSignal): Promise<RemoteMediaResult>;
  readonly call: RelayCall;
  readonly signal: AbortSignal;
  emit(chunk: UIMessageChunk, statusKey?: string): void;
  waitForModelRetry?(attempt: number, signal: AbortSignal): Promise<void>;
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

function errorInfo(error: unknown, code = "DESKTOP_TOOL_FAILED"): ErrorInfo {
  return error instanceof Error
    ? { code, message: error.message, name: error.name }
    : { code, message: typeof error === "string" ? error : String(error) };
}

function runtimeUsage(usage: unknown): Usage {
  const value = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const input = value.inputTokenDetails as Record<string, unknown> | undefined;
  const number = (candidate: unknown) => (typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0);
  return {
    inputTokens: number(value.inputTokens),
    outputTokens: number(value.outputTokens),
    cacheReadTokens: number(input?.cacheReadTokens),
    cacheWriteTokens: number(input?.cacheWriteTokens),
  };
}

function effectClass(metadata: unknown): "read" | "write" | "destructive" | "unknown" {
  const effect = toolPolicyFromMetadata(metadata)?.effect;
  if (effect === "none" || effect === "read") return "read";
  if (effect === "add" || effect === "update" || effect === "write") return "write";
  return effect === "destructive" ? "destructive" : "unknown";
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value;
}

async function prepareDesktopContextFiles(messages: UIMessage[], signal: AbortSignal): Promise<UIMessage[]> {
  const projectParts = async (parts: UIMessage["parts"]): Promise<UIMessage["parts"]> =>
    Promise.all(
      parts.map(async (part) => {
        if (part.type === "steering-message") {
          return { ...part, parts: await projectParts(part.parts as UIMessage["parts"]) } as typeof part;
        }
        if ((part.type !== "file" && part.type !== "reasoning-file") || part.url.startsWith("data:")) return part;
        signal.throwIfAborted();
        const path = part.url.startsWith("file:") ? fileURLToPath(part.url) : part.url;
        const bytes = await readFile(path);
        signal.throwIfAborted();
        return { ...part, url: `data:${part.mediaType};base64,${bytes.toString("base64")}` };
      }),
    );
  return Promise.all(messages.map(async (message) => ({ ...message, parts: await projectParts(message.parts) })));
}

async function modelOutputForTool(definition: ToolSet[string], callId: string, input: unknown, output: unknown) {
  const converted = definition.toModelOutput
    ? await definition.toModelOutput({ toolCallId: callId, input, output })
    : typeof output === "string"
      ? ({ type: "text", value: output } as const)
      : ({ type: "json", value: output as never } as const);
  return freezeToolResultOutput(converted as never);
}

/** Desktop transport/effect adapter. It owns no logical lifecycle. */
export class DesktopKernelHost implements SessionHostPorts, AsyncDisposable {
  readonly #input: DesktopKernelHostInput;
  readonly #resources = new AsyncDisposableStack();
  #tools: ReturnType<typeof buildAgentToolRouter>;
  readonly #executor: AtomicToolExecutor;
  readonly #staticManifests: AgentToolManifest[];
  readonly #pluginManifests: AgentToolManifest[];
  readonly #instructionSkills: NonNullable<InstructionContributions["skills"]>;
  readonly #attachmentRoot: string;
  readonly #reviewerBinding: { model: ReturnType<typeof relayModel> };
  #instructions: string;
  readonly #catalogRevision: string;
  readonly #workspaceGeneration: string;
  #config: InferenceConfig;
  #preparedSettingsRevision: number;
  #providerBoundaryOrdinal = 0;
  readonly #policyReviewChangeIds = new Map<string, string>();

  private constructor(
    input: DesktopKernelHostInput,
    tools: ReturnType<typeof buildAgentToolRouter>,
    staticManifests: AgentToolManifest[],
    pluginManifests: AgentToolManifest[],
    executor: AtomicToolExecutor,
    config: InferenceConfig,
    settingsRevision: number,
    instructions: string,
    instructionSkills: NonNullable<InstructionContributions["skills"]>,
    attachmentRoot: string,
    reviewerBinding: { model: ReturnType<typeof relayModel> },
    catalogRevision: string,
  ) {
    this.#input = input;
    this.#tools = tools;
    this.#staticManifests = staticManifests;
    this.#pluginManifests = pluginManifests;
    this.#executor = executor;
    this.#config = config;
    this.#preparedSettingsRevision = settingsRevision;
    this.#instructions = instructions;
    this.#instructionSkills = instructionSkills;
    this.#attachmentRoot = attachmentRoot;
    this.#reviewerBinding = reviewerBinding;
    this.#catalogRevision = catalogRevision;
    this.#workspaceGeneration = canonicalDigest(input.sessionSnapshot.workspace);
  }

  static async create(input: DesktopKernelHostInput): Promise<DesktopKernelHost> {
    const hostRef: { current?: DesktopKernelHost } = {};
    const settings = input.journal.settings(input.sessionSnapshot.id, input.recoveryBoundary?.settingsRevision);
    const reasoningEffort = (settings.reasoningEffort ?? "none") as ReasoningEffort;
    const config = await input.config(settings.providerId, reasoningEffort, input.signal);
    assertFrozenDesktopProvider(settings, config);
    const reviewerBinding = { model: relayModel(config, input.call) };
    const turnId = input.sessionSnapshot.turnId;
    if (!turnId) throw new Error("本地轮次缺少标识");
    const frozenPluginSnapshot = input.journal.turnPluginSnapshot(input.sessionSnapshot.id, turnId);
    const { snapshot, bodies } = await resolveDesktopPlugins(
      input.directory,
      frozenPluginSnapshot,
      input.sessionSnapshot.pluginActivations,
      input.resolvePlugins,
      input.signal,
    );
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
    const pluginSet = await input.plugins.load(snapshot, { signal: input.signal } satisfies AgentPluginContext);
    if (pluginSet.skills.some((skill) => !bodies.has(`${skill.pluginId}:${skill.name}`))) {
      await pluginSet.dispose();
      throw new Error("本地执行尚未配置插件 Skill asset loader");
    }
    const portable = createPortableToolRegistry({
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
      workspaceRoot: input.sessionSnapshot.workspace,
    });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const executor = new AtomicToolExecutor({
      authorizationMode: settings.authorizationMode,
      workspacePermissionProfile: workspacePermission.profile,
      networkPermissionRequests: "enabled",
      fileSystemPolicy: {
        workspaceRoot: "/",
        workingDirectory: input.sessionSnapshot.workspace,
        immutableWriteRoots: [...input.controlDirectories],
      },
      execPolicy: new ExecPolicy(),
      approvalReviewer: createModelApprovalReviewer(
        () => reviewerBinding.model,
        (request, invoke) => {
          if (hostRef.current === undefined) throw new Error("Desktop Kernel Host is not ready for policy review");
          return hostRef.current.#runPolicyReviewModel(request, invoke);
        },
        () => input.signal,
      ),
      sessionServices: input.services,
    });
    const { environment, executionManifests } = localExecutionTools(
      { workspace: input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
      input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      executor,
      attachmentRoot,
    );
    const staticManifests = [...portable.manifests, ...media];
    const tools = buildAgentToolRouter([...staticManifests, ...executionManifests], pluginSet.manifests, {
      loadedTools: [],
    });
    const instructions = buildInstructionPlan({
      modelInstructions: config.instructions,
      input: { memories: [] },
      contributions: { skills: portable.skills },
      environment,
    }).render();
    const host = new DesktopKernelHost(
      input,
      tools,
      staticManifests,
      pluginSet.manifests,
      executor,
      config,
      settings.revision,
      instructions,
      portable.skills,
      attachmentRoot,
      reviewerBinding,
      catalogRevision,
    );
    hostRef.current = host;
    host.#resources.defer(() => pluginSet.dispose());
    host.#resources.defer(() => executor.close());
    try {
      if (input.recoveryBoundary) host.validateRecoveryBinding(await host.recoveryBinding());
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
    const settings = this.#callSettings(view, callId);
    return {
      execution: new SessionExecution(
        this.#input.session.forTurnAttempt(turnId, this.#input.attemptEpoch),
        turnId,
        this.#input.attemptEpoch,
        this.#catalogRevision,
        `settings:${settings.revision}`,
        permissionProfileIdForAuthorizationMode(settings.authorizationMode),
        this.#workspaceGeneration,
      ),
    };
  }

  async modelTransport(_action: Parameters<SessionHostPorts["modelTransport"]>[0], scope: SessionProgramScope) {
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
    await this.#executor.activateAuthorizationMode(settings.authorizationMode);
    const workspacePermission = compilePermissionProfile(":workspace", {
      workspaceRoot: this.#input.sessionSnapshot.workspace,
    });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const { environment, executionManifests } = localExecutionTools(
      { workspace: this.#input.sessionSnapshot.workspace, authorizationMode: settings.authorizationMode },
      this.#input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      this.#executor,
      this.#attachmentRoot,
    );
    const loadedTools = restoreToolLoadout(projectSessionUIMessages(scope.view));
    this.#tools = buildAgentToolRouter([...this.#staticManifests, ...executionManifests], this.#pluginManifests, {
      loadedTools,
    });
    this.#instructions = buildInstructionPlan({
      modelInstructions: this.#config.instructions,
      input: { memories: [] },
      contributions: { skills: this.#instructionSkills },
      environment,
    }).render();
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
    const stored = this.#input.journal.contextCheckpoint(this.#input.sessionSnapshot.id);
    let compacted = false;
    const publishContextUsage = (usedTokens: number, estimated = true) => {
      const value = {
        contextWindow: this.#config.contextWindow,
        autoCompactAt: resolveContextWindow(this.#config).compactAt,
        usedTokens,
        estimated,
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
          toolCatalogDigest: this.#catalogRevision,
          workspaceDigest: this.#workspaceGeneration,
          compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
        },
        stored,
        model,
        tools: this.#tools.tools,
        limits: this.#config,
        compactionRetry: retry,
        instructions: this.#instructions,
        prepareRecent: (recent: UIMessage[]) => prepareDesktopContextFiles(recent, runSignal),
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
        onOutput: () => void,
      ): Promise<RuntimeModelRunResult> => {
        const workspaceObservation = await this.#input.workspaces.observe(
          this.#input.sessionSnapshot.workspace,
          this.#input.sessionSnapshot.id,
        );
        if (workspaceObservation.paths.length > 0) {
          messages = appendWorkspaceChangeEvent(messages, [...workspaceObservation.paths]);
        }

        let step: ModelStepEvent | undefined;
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
        const agent = createModelRun({
          id: "desktop-model-run",
          model,
          tools: this.#tools.tools,
          activeTools: this.#tools.activeTools,
          toolOrder: this.#tools.toolOrder,
          maxOutputTokens: this.#config.maxOutputTokens,
          maxRetries: 0,
          middleware: [modelRetry.middleware],
          instructions: this.#instructions,
          onStepEnd: (event) => {
            step = event as unknown as ModelStepEvent;
          },
        });
        const result = await agent.stream({ messages, abortSignal: runSignal });
        const stream = result.toUIMessageStream({
          sendSources: true,
          sendStart: false,
          sendFinish: false,
          generateMessageId: () => this.#input.sessionSnapshot.turnId!,
          onError: (error) => (error instanceof Error ? error.message : String(error)),
        });
        const preview = new ModelRunPreview(
          `${this.#input.sessionSnapshot.turnId}:model:${stepNumber}`,
          this.#input.emit,
          onOutput,
        );
        await preview.publish(stream, signal);
        if (step === undefined) throw new Error("single Desktop ModelRun ended without a provider step result");
        const modelResult = this.#modelResult(stepNumber, step, preview);
        if (modelResult.usage && modelResult.usage.inputTokens > 0) {
          publishContextUsage(modelResult.usage.inputTokens, false);
        }
        return modelResult;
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
    const changeId = `policy-review_${canonicalDigest({
      action: request.action,
      callId: request.toolCallId,
      category: request.category,
      policyRevision: request.action.policyRevision,
      reason: request.reason,
      turnId,
    })}`;
    const context = new RuntimeContextChangeExecution(
      this.#input.session.forTurnAttempt(turnId, this.#input.attemptEpoch),
      changeId,
      turnId,
      { kind: "policy-review" },
    );
    const tracked = await context.runModel({
      modelId: this.#config.model,
      settingsRevision: settings.revision,
      claim: (modelRunId) => this.#claimProviderBoundary(modelRunId),
      invoke: async () => {
        const value = await invoke();
        return { usage: runtimeTokenUsage(value.usage), value };
      },
    });
    this.#policyReviewChangeIds.set(request.toolCallId, changeId);
    return tracked.value;
  }

  private async recoveryBinding() {
    const projection = await this.#input.session.load();
    return {
      sourceHistoryRevision: projection.position,
      sourceHistoryDigest: canonicalDigest(projectSessionUIMessages(projection.view)),
      instructionDigest: canonicalDigest(this.#instructions),
      toolCatalogDigest: this.#catalogRevision,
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
      snapshot: {
        schemaVersion: 1,
        execution: {
          operation: this.#input.operation,
          reasoningEffort: settings.reasoningEffort ?? "none",
          authorizationMode: settings.authorizationMode,
          pluginActivations: this.#input.sessionSnapshot.pluginActivations as never,
          skills: [],
          generateTitle: false,
          activeSkillName: null,
          clientCapabilities: this.#input.sessionSnapshot.clientCapabilities as
            | Readonly<Record<string, unknown>>
            | undefined,
          instructions: null,
          providerBinding: {
            id: this.#config.providerId,
            model: this.#config.model,
            contextWindow: this.#config.contextWindow,
            maxOutputTokens: this.#config.maxOutputTokens,
            supportsImageInput: true,
          },
        },
      },
    });
  }

  async planCall(callId: string, scope: SessionProgramScope): Promise<SessionCallPlan> {
    const call = scope.view.calls[callId];
    if (!call) throw new Error(`Call ${callId} does not exist`);
    const executionSettings = this.#callSettings(scope.view, callId);
    const definition = this.#tools.tools[call.capability.name] as
      | (ToolSet[string] & { execute?: (input: unknown, options: Record<string, unknown>) => unknown })
      | undefined;
    if (!definition) throw new Error(`Desktop tool ${call.capability.name} is unavailable`);
    if (!definition.execute && call.executionOwner !== "client" && call.capability.name !== "request_permissions") {
      throw new Error(`Desktop tool ${call.capability.name} is not executable`);
    }
    const messages = await projectSessionModelMessages(scope.view);
    const atomic = await this.#executor.planCall(
      scope.view,
      callId,
      messages,
      `settings:${executionSettings.revision}`,
      executionSettings.authorizationMode,
    );
    return {
      execution: {
        callId,
        ...(this.#policyReviewChangeIds.has(callId)
          ? { policyReviewChangeId: this.#policyReviewChangeIds.get(callId)! }
          : {}),
        authority: atomic.authority,
        action: atomic.action,
        effectClass: effectClass(definition.metadata),
        operationId: atomic.operationId,
        policy: atomic.policyRevision,
        sandboxDenial: atomic.sandboxDenial,
      },
      decision: atomic.decision,
      effectInput: { toolName: call.capability.name, input: atomic.input },
      concurrency: this.#tools.manifests.find((manifest) => manifest.name === call.capability.name)?.planning
        .parallelizable
        ? "shared"
        : "exclusive",
      execute: async (permit: ExecutionPermit, signal?: AbortSignal) => {
        if (!definition.execute) {
          throw new Error(`Client Call ${callId} must be settled by an Interaction response`);
        }
        try {
          assertPermittedAction(permit, callId, atomic);
          const value = definition.execute!(atomic.input, {
            abortSignal: signal,
            context: {
              runId: this.#input.sessionSnapshot.turnId,
              attemptEpoch: String(this.#input.attemptEpoch),
              sessionId: this.#input.sessionSnapshot.id,
            },
            executionPermit: permit,
            messages,
            toolCallId: callId,
          });
          let output: unknown;
          if (isAsyncIterable(value)) for await (const item of value) output = item;
          else output = await value;
          const modelOutput = await modelOutputForTool(definition, callId, atomic.input, output);
          const denial = sandboxDeniedSettlement(call.capability.name, output, atomic.sandboxDenial);
          if (denial !== undefined) return { callId, ...denial, modelOutput };
          const semanticError = isToolOutcome(output) && output.ok === false ? output.error : undefined;
          return {
            callId,
            outcome: semanticError ? "failed" : "completed",
            output,
            ...(semanticError ? { error: { code: semanticError.code, message: semanticError.message } } : {}),
            modelOutput,
          };
        } catch (error) {
          const failure = errorInfo(error);
          return {
            callId,
            outcome: signal?.aborted ? "interrupted" : "failed",
            error: failure,
            modelOutput: freezeToolResultOutput({ type: "error-text", value: failure.message }),
          };
        }
      },
    };
  }

  async reconcileEffect(effect: Parameters<SessionHostPorts["reconcileEffect"]>[0]) {
    return {
      callId: effect.callId,
      outcome: "unknown" as const,
      error: {
        code: "EFFECT_OUTCOME_UNKNOWN",
        message: `Effect ${effect.effectId} was claimed but its external outcome cannot be proven`,
      },
    };
  }

  async [Symbol.asyncDispose]() {
    await this.#resources.disposeAsync();
  }

  #modelResult(stepNumber: number, event: ModelStepEvent, preview: ModelRunPreview): RuntimeModelRunResult {
    const parts: NonNullable<RuntimeModelRunResult["parts"]>[number][] = [];
    let fileOrdinal = 0;
    const reasoning = preview.reasoningIds();
    const settlements = providerToolSettlements(event.content);
    for (const [ordinal, part] of event.content.entries()) {
      if (part.type === "tool-call") {
        const toolMetadata = part.toolMetadata ?? this.#tools.tools[part.toolName]?.metadata;
        const policy = toolPolicyFromMetadata(toolMetadata);
        const call: RuntimeRecordedCall = {
          callId: part.toolCallId,
          name: part.toolName,
          input: part.input,
          ordinal,
          label: part.title,
          inputError:
            part.dynamic === true && part.invalid === true ? errorInfo(part.error, "INVALID_TOOL_INPUT") : undefined,
          executionOwner: part.providerExecuted ? "provider" : policy?.execution === "client" ? "client" : "runtime",
          providerOptions: freezeProviderOptions(part.providerMetadata),
          toolMetadata,
        };
        parts.push({
          type: "call",
          call,
          providerSettlement: settlements.get(call.callId),
          ...(call.executionOwner === "client" && !call.inputError && call.name === "ask_user"
            ? {
                interaction: {
                  interactionId: `interaction_${canonicalDigest({
                    sessionId: this.#input.sessionSnapshot.id,
                    turnId: this.#input.sessionSnapshot.turnId,
                    callId: call.callId,
                  })}`,
                  call,
                  subjectRevision: 1,
                  request: {
                    kind: "question" as const,
                    prompt: "Answer the requested questions.",
                  },
                },
              }
            : {}),
        });
        continue;
      }
      const content: RuntimeRecordedContent | undefined =
        part.type === "text" || part.type === "reasoning"
          ? {
              partId:
                part.type === "reasoning"
                  ? reasoning.shift()!
                  : `${this.#input.sessionSnapshot.turnId}:model:${stepNumber}:content:${ordinal}`,
              kind: part.type,
              phase: "reply",
              value: part.text,
              ordinal,
              providerOptions: freezeProviderOptions(part.providerMetadata),
            }
          : part.type === "file" || part.type === "reasoning-file"
            ? {
                partId: `${this.#input.sessionSnapshot.turnId}:model:${stepNumber}:content:${ordinal}`,
                kind: part.type,
                phase: "reply",
                value: preview.file(fileOrdinal++),
                mediaType: part.file.mediaType,
                ordinal,
                providerOptions: freezeProviderOptions(part.providerMetadata),
              }
            : part.type === "source"
              ? {
                  partId: `${this.#input.sessionSnapshot.turnId}:model:${stepNumber}:content:${ordinal}`,
                  kind: "source",
                  phase: "reply",
                  value: part,
                  ordinal,
                }
              : undefined;
      if (content) parts.push({ type: "content", content });
    }
    return {
      stepNumber,
      finishReason: event.finishReason,
      generationId: event.response.id,
      outcome: modelRunOutcome(event.finishReason),
      parts,
      usage: runtimeUsage(event.usage),
    };
  }
}
