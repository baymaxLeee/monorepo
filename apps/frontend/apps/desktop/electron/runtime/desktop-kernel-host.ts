import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  buildAgentToolRouter,
  buildInstructionPlan,
  appendWorkspaceChangeEvent,
  canonicalApprovalRequest,
  canonicalDigest,
  compilePermissionProfile,
  createMediaToolManifests,
  createModelApprovalReviewer,
  createModelRun,
  createModelStreamRetryPolicy,
  createPortableToolRegistry,
  ExecPolicy,
  freezeProviderOptions,
  freezeToolResultOutput,
  isToolOutcome,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  projectSessionModelMessages,
  projectSessionUIMessages,
  projectRuntimeContext,
  resolveContextWindow,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  projectToolSources,
  restoreToolLoadout,
  runtimeTokenUsage,
  RuntimeContextChangeExecution,
  RuntimeSessionExecution,
  sandboxDeniedSettlement,
  sandboxRetryForCall,
  SessionKernel,
  toolPolicyFromMetadata,
  ToolOrchestrator,
  type AgentPluginContext,
  type AgentToolManifest,
  type ApprovalReviewRequest,
  type ErrorInfo,
  type ExecutionPolicyDecision,
  type InstructionContributions,
  type ResolvedPluginSet,
  type SessionServices,
  type ResolvedTurnPluginSnapshot,
  type RuntimeModelRunResult,
  type RuntimeRecordedCall,
  type RuntimeRecordedContent,
  type SessionKernelCallPlan,
  type SessionKernelHost,
  type SessionStepScope,
  type StoredRuntimeSession,
  type Usage,
} from "@repo/agent-runtime";
import type { ToolSet, UIMessage, UIMessageChunk } from "ai";

import type { LocalThread } from "../../contracts/bridge.generated";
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
import type { DesktopSessionStore } from "./session-store";
import type { LocalWorkspaces } from "./workspace";

interface ModelStepEvent {
  readonly content: readonly any[];
  readonly finishReason: string;
  readonly response: { readonly id: string };
  readonly usage: unknown;
}

export interface DesktopKernelHostInput {
  readonly thread: LocalThread;
  readonly session: StoredRuntimeSession;
  readonly attemptEpoch: number;
  readonly operation: "delivery" | "interaction-response" | "regenerate";
  readonly recoveryBoundary?: LocalTurnRecoveryBoundary;
  readonly store: DesktopSessionStore;
  readonly journal: LocalJournal;
  readonly directory: string;
  readonly controlDirectories: readonly string[];
  readonly workspaces: LocalWorkspaces;
  readonly plugins: {
    load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
  };
  readonly services: SessionServices;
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

function normalizedApproval(status: unknown): { readonly type: string; readonly reason?: string } {
  if (status === undefined || status === "not-applicable") return { type: "not-applicable" };
  if (typeof status === "string") return { type: status };
  if (status && typeof status === "object" && typeof (status as { type?: unknown }).type === "string") {
    const value = status as { type: string; reason?: unknown };
    return { type: value.type, ...(typeof value.reason === "string" ? { reason: value.reason } : {}) };
  }
  return { type: "denied", reason: "tool policy returned an invalid decision" };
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
export class DesktopKernelHost implements SessionKernelHost, AsyncDisposable {
  readonly #input: DesktopKernelHostInput;
  readonly #resources = new AsyncDisposableStack();
  #tools: ReturnType<typeof buildAgentToolRouter>;
  readonly #orchestrator: ToolOrchestrator;
  readonly #staticManifests: AgentToolManifest[];
  readonly #pluginManifests: AgentToolManifest[];
  readonly #instructionSkills: NonNullable<InstructionContributions["skills"]>;
  readonly #attachmentRoot: string;
  readonly #reviewerBinding: { model: ReturnType<typeof relayModel> };
  #instructions: string;
  readonly #catalogRevision: string;
  readonly #sandboxProfile: string;
  readonly #workspaceGeneration: string;
  #config: InferenceConfig;
  #preparedSettingsRevision: number | undefined;
  #authorizationMode: LocalThread["authorizationMode"];
  #providerBoundaryOrdinal = 0;
  readonly #policyReviewChangeIds = new Map<string, string>();

  private constructor(
    input: DesktopKernelHostInput,
    tools: ReturnType<typeof buildAgentToolRouter>,
    staticManifests: AgentToolManifest[],
    pluginManifests: AgentToolManifest[],
    orchestrator: ToolOrchestrator,
    config: InferenceConfig,
    instructions: string,
    instructionSkills: NonNullable<InstructionContributions["skills"]>,
    attachmentRoot: string,
    reviewerBinding: { model: ReturnType<typeof relayModel> },
    catalogRevision: string,
    sandboxProfile: string,
    authorizationMode: LocalThread["authorizationMode"],
  ) {
    this.#input = input;
    this.#tools = tools;
    this.#staticManifests = staticManifests;
    this.#pluginManifests = pluginManifests;
    this.#orchestrator = orchestrator;
    this.#config = config;
    this.#preparedSettingsRevision = input.store.settings(input.thread.id).revision;
    this.#instructions = instructions;
    this.#instructionSkills = instructionSkills;
    this.#attachmentRoot = attachmentRoot;
    this.#reviewerBinding = reviewerBinding;
    this.#catalogRevision = catalogRevision;
    this.#sandboxProfile = sandboxProfile;
    this.#authorizationMode = authorizationMode;
    this.#workspaceGeneration = canonicalDigest(input.thread.workspace);
  }

  static async create(input: DesktopKernelHostInput): Promise<DesktopKernelHost> {
    const hostRef: { current?: DesktopKernelHost } = {};
    const settings = input.store.settings(input.thread.id);
    const reasoningEffort = (settings.reasoningEffort ?? "none") as ReasoningEffort;
    const config = await input.config(settings.providerId, reasoningEffort, input.signal);
    assertFrozenDesktopProvider(settings, config);
    const reviewerBinding = { model: relayModel(config, input.call) };
    const turnId = input.thread.turnId;
    if (!turnId) throw new Error("本地轮次缺少标识");
    const frozenPluginSnapshot = input.journal.turnPluginSnapshot(input.thread.id, turnId);
    const { snapshot, bodies } = await resolveDesktopPlugins(
      input.directory,
      frozenPluginSnapshot,
      input.thread.pluginActivations,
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
      sessionId: input.thread.id,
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
      delegation: {
        spawn: async () => {
          throw new Error("Desktop durable delegation is unavailable");
        },
        send: async () => {
          throw new Error("Desktop durable delegation is unavailable");
        },
        wait: async () => ({ status: "timeout" as const, tasks: [] }),
        interrupt: async () => {
          throw new Error("Desktop durable delegation is unavailable");
        },
        list: async () => ({ tasks: [] }),
      },
      webSearch: input.webSearch,
      uiAgent: input.thread.clientCapabilities?.uiAgent === "ui-sdk",
      skillSource: { skills: [...bodies.values()] },
    });
    const attachmentRoot = attachmentDirectory(input.directory, input.thread.id);
    const mediaOwnerRef = (callId: string) =>
      createHash("sha256")
        .update(JSON.stringify([input.thread.id, turnId, callId]))
        .digest("hex");
    const media = createMediaToolManifests({
      generateImages: async (request, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(
          input.thread,
          request.reference_paths,
          ["image/"],
          attachmentRoot,
        );
        const remote = await input.media(
          { tool: "generate_images", ownerRef, input: request, references },
          options.abortSignal,
        );
        return persistRemoteMedia(input.thread, ownerRef, remote, request, options.abortSignal);
      },
      generateVideo: async (request, options) => {
        const ownerRef = mediaOwnerRef(options.toolCallId);
        const references = await resolveLocalMediaReferences(
          input.thread,
          request.reference_paths,
          ["image/", "video/", "audio/"],
          attachmentRoot,
        );
        const remote = await input.media(
          { tool: "generate_video", ownerRef, input: request, references },
          options.abortSignal,
        );
        return persistRemoteMedia(input.thread, ownerRef, remote, request, options.abortSignal);
      },
    });
    const workspacePermission = compilePermissionProfile(":workspace", { workspaceRoot: input.thread.workspace });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const orchestrator = new ToolOrchestrator({
      continuation: input.thread.messages.at(-1),
      permissionHistory: input.thread.messages,
      authorizationMode: settings.authorizationMode,
      workspacePermissionProfile: workspacePermission.profile,
      networkPermissionRequests: "enabled",
      fileSystemPolicy: {
        workspaceRoot: "/",
        workingDirectory: input.thread.workspace,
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
      { workspace: input.thread.workspace, authorizationMode: settings.authorizationMode },
      input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      orchestrator,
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
      orchestrator,
      config,
      instructions,
      portable.skills,
      attachmentRoot,
      reviewerBinding,
      catalogRevision,
      permissionProfileIdForAuthorizationMode(settings.authorizationMode),
      settings.authorizationMode,
    );
    hostRef.current = host;
    host.#resources.defer(() => pluginSet.dispose());
    host.#resources.defer(() => orchestrator.close());
    try {
      await host.persistRecoveryBoundary(-1, input.recoveryBoundary?.modelRunId ?? null);
      return host;
    } catch (error) {
      await host[Symbol.asyncDispose]().catch(() => undefined);
      throw error;
    }
  }

  async bindExecution(turnId: string) {
    if (turnId !== this.#input.thread.turnId) throw new Error("physical Desktop attempt changed Turn identity");
    const settings = this.#input.store.settings(this.#input.thread.id);
    return {
      execution: new RuntimeSessionExecution(
        this.#input.session.forTurnAttempt(turnId, this.#input.attemptEpoch),
        turnId,
        this.#input.attemptEpoch,
        this.#catalogRevision,
        `settings:${settings.revision}`,
        this.#sandboxProfile,
        this.#workspaceGeneration,
      ),
    };
  }

  async prepareModelRun(_action: Parameters<SessionKernelHost["prepareModelRun"]>[0], scope: SessionStepScope) {
    const settings = this.#input.store.settings(this.#input.thread.id);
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
    if (this.#authorizationMode !== settings.authorizationMode) {
      await this.#orchestrator.activateAuthorizationMode(settings.authorizationMode);
      this.#authorizationMode = settings.authorizationMode;
    }
    const workspacePermission = compilePermissionProfile(":workspace", {
      workspaceRoot: this.#input.thread.workspace,
    });
    const permission = permissionProfileForAuthorizationMode(settings.authorizationMode, workspacePermission.profile);
    const { environment, executionManifests } = localExecutionTools(
      { workspace: this.#input.thread.workspace, authorizationMode: settings.authorizationMode },
      this.#input.workspaces,
      { id: permissionProfileIdForAuthorizationMode(settings.authorizationMode), profile: permission },
      this.#orchestrator,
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
    const uiMessages = projectSessionUIMessages(scope.view) as UIMessage[];
    const instructionDigest = canonicalDigest(this.#instructions);
    const stored = this.#input.journal.contextCheckpoint(this.#input.thread.id);
    const coveredIndex = stored ? uiMessages.findIndex((message) => message.id === stored.coveredThroughMessageId) : -1;
    const checkpoint =
      stored &&
      coveredIndex >= 0 &&
      stored.sourceHistoryRevision <= scope.view.position &&
      stored.sourceHistoryDigest === canonicalDigest(uiMessages.slice(0, coveredIndex + 1)) &&
      stored.instructionDigest === instructionDigest &&
      stored.toolCatalogDigest === this.#catalogRevision &&
      stored.workspaceDigest === this.#workspaceGeneration &&
      stored.compactorVersion === RUNTIME_CONTEXT_PROJECTION_VERSION
        ? stored
        : null;
    let latestContextTokens = this.#input.thread.contextUsage?.usedTokens ?? 0;
    const contextChangeId = `context_${canonicalDigest({
      attemptEpoch: this.#input.attemptEpoch,
      historyRevision: scope.view.position,
      sessionId: this.#input.thread.id,
      turnId: this.#input.thread.turnId,
    })}`;
    const contextChange = new RuntimeContextChangeExecution(
      this.#input.session.forTurnAttempt(this.#input.thread.turnId!, this.#input.attemptEpoch),
      contextChangeId,
      this.#input.thread.turnId!,
      { kind: "compaction", triggerInputTokens: () => latestContextTokens },
    );
    const publishContextUsage = (usedTokens: number, estimated = true) => {
      latestContextTokens = usedTokens;
      const value = {
        contextWindow: this.#config.contextWindow,
        autoCompactAt: resolveContextWindow(this.#config).compactAt,
        usedTokens,
        estimated,
        compacted: checkpoint !== null,
        categories: [{ id: "conversation" as const, tokens: usedTokens }],
      };
      this.#input.thread.contextUsage = value;
      this.#input.emit({ type: "data-context-usage", data: value, transient: true } as UIMessageChunk, "context-usage");
    };
    const completedToolCallIds = Object.values(scope.view.calls)
      .filter((call) => call.status === "settled")
      .map((call) => call.callId);
    const projected = await projectRuntimeContext({
      messages: uiMessages,
      tools: this.#tools.tools,
      model,
      limits: this.#config,
      checkpoint,
      checkpointRevision: stored?.revision,
      signal: runSignal,
      compactionRetry: retry,
      runCompactionModel: (invoke) =>
        contextChange.runModel({
          modelId: this.#config.model,
          settingsRevision: settings.revision,
          claim: (modelRunId) => this.#claimProviderBoundary(modelRunId),
          invoke,
        }),
      instructions: this.#instructions,
      prepareRecent: (recent) => prepareDesktopContextFiles(recent as UIMessage[], runSignal),
      onContextUsage: (usedTokens) => publishContextUsage(usedTokens),
      onCompaction: (event) =>
        this.#input.emit(
          { type: "data-context-compaction", data: event, transient: true } as UIMessageChunk,
          "context-compaction",
        ),
      ...(completedToolCallIds.length > 0
        ? { stepCheckpoint: { assistantId: this.#input.thread.turnId!, completedToolCallIds } }
        : {}),
      saveCheckpoint: async (next) => {
        const index = uiMessages.findIndex((message) => message.id === next.coveredThroughMessageId);
        if (index < 0) throw new Error("Desktop context checkpoint is outside the selected Session history");
        const at = new Date().toISOString();
        await this.#input.session.commitContextCheckpoint(
          { at, commitId: `${contextChangeId}:completed` },
          {
            changeId: contextChangeId,
            coveredTurnId: this.#input.thread.turnId,
            turnAttemptEpoch: this.#input.attemptEpoch,
            triggerInputTokens: latestContextTokens,
            checkpoint: next,
            binding: {
              sourceHistoryRevision: scope.view.position,
              sourceHistoryDigest: canonicalDigest(uiMessages.slice(0, index + 1)),
              instructionDigest,
              toolCatalogDigest: this.#catalogRevision,
              workspaceDigest: this.#workspaceGeneration,
              compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
            },
          },
        );
      },
    });
    let messages = projected.messages;
    const workspaceObservation = await this.#input.workspaces.observe(
      this.#input.thread.workspace,
      this.#input.thread.id,
    );
    if (workspaceObservation.paths.length > 0) {
      messages = appendWorkspaceChangeEvent(messages, [...workspaceObservation.paths]);
    }
    const stepNumber =
      _action.type === "invoke-model" ? _action.stepNumber : (scope.view.modelRuns[_action.modelRunId]?.ordinal ?? 0);
    return {
      modelId: this.#config.model,
      settingsRevision: settings.revision,
      claim: (modelRunId: string) => this.#claimProviderBoundary(modelRunId),
      invoke: async (signal?: AbortSignal): Promise<RuntimeModelRunResult> => {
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
        const result = await agent.stream({ messages: [...messages], abortSignal: runSignal });
        const stream = result.toUIMessageStream({
          originalMessages: this.#input.thread.messages,
          generateMessageId: () => this.#input.thread.turnId!,
          messageMetadata: ({ part }) => ({
            runId: this.#input.thread.turnId,
            providerId: this.#config.providerId,
            model: this.#config.model,
            status: part.type === "start" ? "streaming" : "completed",
            historyRevision: 0,
          }),
          onError: (error) => (error instanceof Error ? error.message : String(error)),
        });
        await stream.pipeTo(
          new WritableStream<UIMessageChunk>({
            write: (chunk) => this.#input.emit(chunk),
          }),
        );
        if (step === undefined) throw new Error("single Desktop ModelRun ended without a provider step result");
        const modelResult = this.#modelResult(stepNumber, step);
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
    const settings = this.#input.store.settings(this.#input.thread.id);
    const turnId = this.#input.thread.turnId;
    if (!turnId) throw new Error("Desktop policy review requires an active Turn");
    const changeId = `policy-review_${canonicalDigest({
      action: request.action,
      callId: request.toolCallId,
      category: request.category,
      policyRevision: `settings:${settings.revision.toString()}`,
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

  private async persistRecoveryBoundary(
    stepIndex: number,
    modelRunId: string | null,
    preparedBinding?: Awaited<ReturnType<DesktopKernelHost["recoveryBinding"]>>,
  ): Promise<void> {
    const turnId = this.#input.thread.turnId;
    if (!turnId) throw new Error("Desktop recovery boundary requires an active Turn");
    const binding = preparedBinding ?? (await this.recoveryBinding());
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
    const settings = this.#input.store.settings(this.#input.thread.id);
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
    this.#input.journal.persistTurnRecoveryBoundary({
      sessionId: this.#input.thread.id,
      turnId,
      attemptEpoch: this.#input.attemptEpoch,
      stepIndex,
      modelRunId,
      historyRevision: binding.sourceHistoryRevision,
      ...binding,
      snapshot: {
        schemaVersion: 1,
        execution: {
          operation: this.#input.operation,
          reasoningEffort: settings.reasoningEffort ?? "none",
          authorizationMode: settings.authorizationMode,
          pluginActivations: this.#input.thread.pluginActivations as never,
          skills: [],
          generateTitle: false,
          activeSkillName: null,
          clientCapabilities: this.#input.thread.clientCapabilities as Readonly<Record<string, unknown>> | undefined,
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

  async planCall(callId: string, scope: SessionStepScope): Promise<SessionKernelCallPlan> {
    const call = scope.view.calls[callId];
    if (!call) throw new Error(`Call ${callId} does not exist`);
    const frozenApproval = SessionKernel.acceptedCallApproval(scope.view, callId);
    const frozenSettingsRevision = frozenApproval?.approvalPlan?.policyRevision.match(/^settings:(\d+)$/)?.[1];
    const executionSettings = frozenSettingsRevision
      ? this.#input.store.settings(this.#input.thread.id, Number(frozenSettingsRevision))
      : this.#input.store.settings(this.#input.thread.id);
    if (this.#authorizationMode !== executionSettings.authorizationMode) {
      await this.#orchestrator.activateAuthorizationMode(executionSettings.authorizationMode);
      this.#authorizationMode = executionSettings.authorizationMode;
    }
    const definition = this.#tools.tools[call.capability.name] as
      | (ToolSet[string] & { execute?: (input: unknown, options: Record<string, unknown>) => unknown })
      | undefined;
    if (!definition) throw new Error(`Desktop tool ${call.capability.name} is unavailable`);
    if (!definition.execute && call.executionOwner !== "client") {
      throw new Error(`Desktop tool ${call.capability.name} is not executable`);
    }
    const messages = await projectSessionModelMessages(scope.view);
    const retry = sandboxRetryForCall(scope.view, callId);
    const input = structuredClone(retry?.input ?? call.input ?? {});
    const approval =
      call.executionOwner === "client"
        ? { type: "not-applicable" as const }
        : normalizedApproval(
            await this.#orchestrator.toolApproval({
              toolCall: {
                type: "tool-call",
                dynamic: true,
                toolCallId: call.callId,
                toolName: call.capability.name,
                input,
                toolMetadata: call.capability.metadata,
              },
              messages,
              tools: this.#tools.tools,
              toolsContext: {},
              runtimeContext: {},
            } as never),
          );
    const policy = `desktop:${executionSettings.authorizationMode}`;
    const decision: ExecutionPolicyDecision =
      frozenApproval !== undefined || approval.type === "not-applicable"
        ? { type: "allow", policy }
        : approval.type === "user-approval"
          ? {
              type: "approval",
              interactionId: `approval_${canonicalDigest({
                callId,
                authority: retry?.authority ?? { toolName: call.capability.name, input },
                policy,
              })}`,
              subjectRevision: 1,
              request: canonicalApprovalRequest(approval.reason ?? `Allow ${call.capability.name}?`),
            }
          : { type: "deny", policy, reason: approval.reason ?? "tool execution denied by policy" };
    return {
      execution: {
        callId,
        ...(this.#policyReviewChangeIds.has(callId)
          ? { policyReviewChangeId: this.#policyReviewChangeIds.get(callId)! }
          : {}),
        authority: retry?.authority ?? { toolName: call.capability.name, input },
        action: input,
        effectClass: effectClass(definition.metadata),
        operationId: retry === undefined ? callId : `${callId}:retry:${retry.retryId}`,
        policy,
      },
      decision,
      effectInput: { toolName: call.capability.name, input },
      concurrency: "exclusive",
      execute: async (signal?: AbortSignal) => {
        if (!definition.execute) {
          throw new Error(`Client Call ${callId} must be settled by an Interaction response`);
        }
        try {
          const value = definition.execute!(input, {
            abortSignal: signal,
            context: {
              runId: this.#input.thread.turnId,
              attemptEpoch: String(this.#input.attemptEpoch),
              sessionId: this.#input.thread.id,
            },
            messages,
            toolCallId: callId,
          });
          let output: unknown;
          if (isAsyncIterable(value)) for await (const item of value) output = item;
          else output = await value;
          const modelOutput = await modelOutputForTool(definition, callId, input, output);
          for (const source of projectToolSources(definition.metadata, output)) {
            this.#input.emit(
              source.sourceType === "url"
                ? {
                    type: "source-url",
                    sourceId: source.id,
                    url: source.url,
                    title: source.title,
                  }
                : {
                    type: "source-document",
                    sourceId: source.id,
                    mediaType: source.mediaType,
                    title: source.title,
                    filename: source.filename,
                    providerMetadata: source.providerMetadata,
                  },
            );
          }
          const denial = sandboxDeniedSettlement(call.capability.name, input, output);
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

  async reconcileEffect(effect: Parameters<SessionKernelHost["reconcileEffect"]>[0]) {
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

  #modelResult(stepNumber: number, event: ModelStepEvent): RuntimeModelRunResult {
    const parts: NonNullable<RuntimeModelRunResult["parts"]>[number][] = [];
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
          executionOwner: part.providerExecuted ? "provider" : policy?.execution === "client" ? "client" : "runtime",
          providerOptions: freezeProviderOptions(part.providerMetadata),
          toolMetadata,
        };
        parts.push({
          type: "call",
          call,
          ...(call.executionOwner === "client"
            ? {
                approval: {
                  interactionId: `interaction_${canonicalDigest({
                    sessionId: this.#input.thread.id,
                    turnId: this.#input.thread.turnId,
                    callId: call.callId,
                  })}`,
                  call,
                  subjectRevision: 1,
                  request: {
                    kind: "question" as const,
                    prompt:
                      call.name === "ask_user"
                        ? "Answer the requested questions."
                        : `Complete ${call.name} in the client.`,
                  },
                  authority: { toolName: call.name, input: call.input },
                  action: call.input,
                },
              }
            : {}),
        });
        continue;
      }
      const content: RuntimeRecordedContent | undefined =
        part.type === "text" || part.type === "reasoning"
          ? {
              partId: `${this.#input.thread.turnId}:model:${stepNumber}:content:${ordinal}`,
              kind: part.type,
              phase: "reply",
              value: part.text,
              ordinal,
              providerOptions: freezeProviderOptions(part.providerMetadata),
            }
          : part.type === "source"
            ? {
                partId: `${this.#input.thread.turnId}:model:${stepNumber}:content:${ordinal}`,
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
      outcome:
        event.finishReason === "interrupted" ? "interrupted" : event.finishReason === "error" ? "failed" : "completed",
      parts,
      usage: runtimeUsage(event.usage),
    };
  }
}
