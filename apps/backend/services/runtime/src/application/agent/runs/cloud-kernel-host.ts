import type { InferToolSetContext } from "@ai-sdk/provider-utils";
import {
  buildInstructionPlan,
  callModelRun,
  canonicalDigest,
  permissionProfileIdForAuthorizationMode,
  executeSessionModelRun,
  executionPolicyRevision,
  callPolicySettingsRevision,
  projectModelCatalog,
  resolveAgentInstructionRole,
  createModelStreamRetryPolicy,
  OperationRegistry,
  projectSessionModelMessages,
  sessionModelHistoryDigest,
  modelAttachmentProjection,
  RuntimeContextChangeExecution,
  runtimeTokenUsage,
  type ContextCompactionEvent,
  type ApprovalReviewRequest,
  type RuntimeModelRunResult,
  type ModelRetryEvent,
  type SessionRuntimeExecutionHost,
  type SessionRuntimeLifecycleHost,
  type SessionRuntimeModelHost,
  type SessionExecutionBinding,
  type SessionProgramScope,
  type SessionCommitPublisher,
  type StoredRuntimeSession,
} from "@repo/agent-runtime";
import type { InstructionInput } from "@repo/agent-runtime";
import type { ModelMessage, UIMessage, UIMessageChunk } from "ai";

import type { ReasoningEffort } from "#runtime/provider-model";

import { resolveStepProvider } from "../../../infrastructure/clients/step-provider.js";
import { createInferenceModel } from "../../inference/provider.js";
import type { ModelRunSettings, ModelRunSettingsReader } from "../../model-run-settings.js";
import { getSessionAttachment } from "../../session-files.js";
import { RunSandbox } from "../adapters/cloud-sandbox.js";
import { sessionFileUrl } from "../context/file-parts.js";
import {
  assertContextGeneration,
  loadContextCheckpoint,
  resolveContextProjectionBinding,
  workspaceContentDigest,
  type ContextProjectionBinding,
  type ExpectedContextGeneration,
} from "../context/model-context.js";
import { transformFilePartsForModel } from "../context/model-files.js";
import { createPublishedAgentPartStream } from "../streams/native-parts.js";
import type { ToolCatalog } from "../tools/catalog.js";
import type { RuntimeProviderCapability, TurnCapabilities } from "./capabilities.js";
import { currentModelRunSettings, type RunLeaseToken } from "./physical.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

type ResolvedCatalog = Awaited<ReturnType<ToolCatalog["resolve"]>>;

export interface CloudKernelHostInput {
  readonly session: StoredRuntimeSession;
  readonly commits: SessionCommitPublisher;
  readonly lease: RunLeaseToken;
  readonly provider: RuntimeProviderCapability;
  readonly capabilities: TurnCapabilities;
  readonly authorizationMode: Parameters<ToolCatalog["resolve"]>[4];
  readonly capturedSettings: (settings: ModelRunSettings) => void;
  readonly modelRunSettings: ModelRunSettingsReader;
  readonly pluginSnapshot: Parameters<ToolCatalog["resolve"]>[2];
  readonly instructionInput: InstructionInput;
  readonly activeSkillName?: string | null;
  readonly delegation: Parameters<ToolCatalog["resolve"]>[1]["delegation"];
  readonly toolCatalog: ToolCatalog;
  readonly signal: AbortSignal;
  readonly originalMessages: readonly AnyUIMessage[];
  readonly assistantMessageId: string;
  readonly publishModelChunk: (chunk: UIMessageChunk) => void;
  readonly emitModelRetry: (event: ModelRetryEvent) => void;
  readonly emitContextUsage?: (
    activeContextTokens: number,
    provider: RuntimeProviderCapability,
    compacted: boolean,
  ) => void;
  readonly emitContextCompaction?: (event: ContextCompactionEvent) => void;
  readonly expectedContextGeneration?: ExpectedContextGeneration & { historyRevision: number };
  persistModelRunBoundary(input: {
    readonly provider: RuntimeProviderCapability;
    readonly settings: ModelRunSettings;
    readonly stepIndex: number;
    readonly modelRunId?: string;
    readonly binding: ContextProjectionBinding;
  }): Promise<void>;
  readonly onModelEnd?: (input: {
    readonly finishReason: string;
    readonly usage: unknown;
    readonly provider: RuntimeProviderCapability;
  }) => void | Promise<void>;
}

/** Cloud owns transports and resources only. Every semantic decision and fact
 * is delegated to SessionProgram and SessionExecution. */
export class CloudKernelHost
  implements SessionRuntimeModelHost, SessionRuntimeLifecycleHost, SessionRuntimeExecutionHost, AsyncDisposable
{
  readonly #input: CloudKernelHostInput;
  readonly #catalog: ResolvedCatalog;
  readonly #sandbox: RunSandbox;
  #instructions: string;
  readonly #toolContext: Record<string, unknown>;
  #provider: RuntimeProviderCapability;
  #reasoningEffort: ReasoningEffort;
  #preparedSettings: ModelRunSettings;
  #providerBoundaryOrdinal = 0;
  readonly operations: OperationRegistry;
  #disposed = false;

  private constructor(
    input: CloudKernelHostInput,
    catalog: ResolvedCatalog,
    sandbox: RunSandbox,
    instructions: string,
    toolContext: Record<string, unknown>,
  ) {
    this.#input = input;
    this.#catalog = catalog;
    this.#sandbox = sandbox;
    this.#instructions = instructions;
    this.#toolContext = toolContext;
    this.#provider = input.provider;
    this.#preparedSettings = input.modelRunSettings.snapshot();
    this.#reasoningEffort = this.#preparedSettings.reasoningEffort;
    this.operations = new OperationRegistry(input.lease.sessionId, input.session.operationStore);
  }

  static async create(input: CloudKernelHostInput): Promise<CloudKernelHost> {
    let host: CloudKernelHost | undefined;
    const skills = input.capabilities.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      loadBody: async () => {
        const files = Object.keys(skill.files).sort();
        return files.length === 0 ? skill.body : `${skill.body}\n\nAvailable skill files:\n${files.join("\n")}`;
      },
      loadFile: async (path: string) => {
        const file = skill.files[path];
        if (file === undefined) throw new Error(`skill ${skill.id} file ${path} is unavailable`);
        return file;
      },
    }));
    const catalog = await input.toolCatalog.resolve(
      {
        turnId: input.lease.runId,
        sessionId: input.lease.sessionId,
        signal: input.signal,
      },
      {
        textProvider: input.provider,
        media: input.capabilities.media,
        delegation: {
          ...input.delegation,
          async spawn(command, signal) {
            await sandbox.ensure(signal);
            return input.delegation.spawn(command, signal);
          },
          async send(command, signal) {
            if (command.target !== "parent") await sandbox.ensure(signal);
            return input.delegation.send(command, signal);
          },
        },
      },
      input.pluginSnapshot,
      { activeSkillName: input.activeSkillName, skills },
      input.authorizationMode,
      { uiAgent: input.capabilities.client?.uiAgent === "ui-sdk" },
      {
        approvalReviewModel: (request, invoke) => {
          if (host === undefined) throw new Error("Cloud Kernel Host is not ready for policy review");
          return host.#runPolicyReviewModel(request, invoke);
        },
      },
    );
    const toolContext = {
      runId: input.lease.runId,
      attemptEpoch: input.lease.attemptEpoch.toString(),
      sessionId: input.lease.sessionId,
      media: input.capabilities.media,
    };
    const sandbox = new RunSandbox(
      toolContext,
      undefined,
      input.signal,
      catalog.permissionProfile,
      catalog.processManager,
    );
    try {
      await sandbox.observeWorkspaceBaseline();
      const initialView = (await input.session.load()).view;
      if (Object.values(initialView.tasks).some((task) => task.status === "running")) {
        await sandbox.ensure(input.signal);
      }
      const instructions = buildInstructionPlan({
        input: {
          ...input.instructionInput,
          activatedSkill: catalog.activatedSkill,
          agentRole: resolveAgentInstructionRole(initialView),
        },
        contributions: catalog.contributions,
        environment: catalog.environment,
      }).render();
      host = new CloudKernelHost(input, catalog, sandbox, instructions, toolContext);
      if (input.expectedContextGeneration)
        assertContextGeneration(
          await host.recoveryBinding(input.expectedContextGeneration.historyRevision),
          input.expectedContextGeneration,
        );
      return host;
    } catch (error) {
      await Promise.allSettled([sandbox.dispose(), catalog.dispose()]);
      throw error;
    }
  }

  async #settingsAt(revision: number | undefined) {
    if (revision === undefined || BigInt(revision) === this.#preparedSettings.revision) return this.#preparedSettings;
    return currentModelRunSettings(this.#input.lease, revision);
  }

  #callSettings(view: SessionProgramScope["view"], callId?: string) {
    const issuer = callId && callModelRun(view, view.calls[callId]!);
    return this.#settingsAt(issuer ? view.modelRuns[issuer]!.settingsRevision : undefined);
  }

  get workspaceAttached() {
    return this.#sandbox.attached;
  }

  get frozenSettings() {
    return this.#catalog.runtimeSettings;
  }

  get frozenCatalog() {
    return { tools: this.#catalog.tools, manifests: this.#catalog.manifests };
  }

  async resolveContext(callId: string, scope: SessionProgramScope) {
    const revision = callPolicySettingsRevision(scope.view, callId);
    const settings =
      revision === undefined ? this.#input.modelRunSettings.snapshot() : await this.#settingsAt(revision);
    const catalog = await projectModelCatalog(this.#catalog, scope.view);
    return {
      catalogRevision: catalog.digest,
      messages: await projectSessionModelMessages(scope.view, this.#fileProjection(scope.signal ?? this.#input.signal)),
      policyRevision: executionPolicyRevision(this.frozenSettings, settings.authorizationMode),
      authorizationMode: settings.authorizationMode,
    };
  }

  executionOptions({ callId, messages, signal }: Parameters<SessionRuntimeExecutionHost["executionOptions"]>[0]) {
    return {
      abortSignal: signal,
      context: this.#toolContext,
      experimental_sandbox: this.#sandbox,
      messages,
      toolCallId: callId,
    };
  }

  async waitWithAttachedEnvironment(scope: SessionProgramScope) {
    if ((await this.#input.session.load()).position !== scope.view.position) return;
    const latestModelRun = Object.values(scope.view.modelRuns)
      .filter((run) => "turnId" in run.owner && run.owner.turnId === this.#input.lease.runId)
      .sort((left, right) => right.introducedAt - left.introducedAt)[0];
    await this.#input.persistModelRunBoundary({
      provider: this.#provider,
      settings: this.#preparedSettings,
      stepIndex: this.#providerBoundaryOrdinal++,
      modelRunId: latestModelRun?.modelRunId,
      binding: await this.recoveryBinding(),
    });
    if ((await this.#input.session.load()).position !== scope.view.position) return;
    await this.#input.commits.waitAfter(scope.view.position, this.#input.signal);
    this.#input.signal.throwIfAborted();
  }

  publishedThrough(position: number, signal?: AbortSignal) {
    return this.#input.commits.publishedThrough(position, signal);
  }

  async bindExecution(
    turnId: string,
    view: SessionProgramScope["view"],
    callId?: string,
  ): Promise<SessionExecutionBinding> {
    if (turnId !== this.#input.lease.runId) {
      throw new Error(`physical attempt ${this.#input.lease.runId} cannot execute Turn ${turnId}`);
    }
    const revision = callPolicySettingsRevision(view, callId);
    const settings =
      revision === undefined ? this.#input.modelRunSettings.snapshot() : await this.#settingsAt(revision);
    return {
      catalogRevision:
        (callId && view.calls[callId]?.catalogRevision) || (await projectModelCatalog(this.#catalog, view)).digest,
      policyRevision: executionPolicyRevision(this.frozenSettings, settings.authorizationMode),
      sandboxProfile: permissionProfileIdForAuthorizationMode(settings.authorizationMode),
      workspaceGeneration: await workspaceContentDigest(this.#input.lease.sessionId),
      authorizationMode: settings.authorizationMode,
      environment: this.#catalog.environment,
    };
  }

  async recoveryBinding(before?: number, remoteBinding: string | null = null): Promise<ContextProjectionBinding> {
    const projection = await this.#input.session.load();
    const instructions = this.#renderInstructions(projection.view);
    return resolveContextProjectionBinding({
      sessionId: this.#input.lease.sessionId,
      historyRevision: projection.position,
      historyDigest: sessionModelHistoryDigest(projection.view),
      instructionDigest: canonicalDigest(instructions),
      toolCatalogDigest: (await projectModelCatalog(this.#catalog, projection.view, before)).digest,
      remoteBinding,
    });
  }

  async modelTransport(_action: Parameters<SessionRuntimeModelHost["modelTransport"]>[0], scope: SessionProgramScope) {
    this.#instructions = this.#renderInstructions(scope.view);
    const selected =
      _action.type === "resume-model"
        ? await this.#settingsAt(scope.view.modelRuns[_action.modelRunId]!.settingsRevision)
        : this.#input.modelRunSettings.snapshot();
    if (selected.providerId !== this.#provider.id || selected.model !== this.#provider.model) {
      const renewed = await resolveStepProvider(
        this.#input.lease.sessionId,
        selected.providerId,
        scope.signal ?? this.#input.signal,
      );
      if (renewed.model !== selected.model) throw new Error("authorized provider model differs from captured settings");
      this.#provider = renewed;
    }
    this.#input.capturedSettings(selected);
    this.#preparedSettings = selected;
    this.#sandbox.setHelperPermissionProfile(await this.#catalog.activateAuthorizationMode(selected.authorizationMode));
    this.#reasoningEffort = selected.reasoningEffort;
    this.#catalog.setTextProvider(this.#provider, this.#reasoningEffort);
    const binding = createInferenceModel(this.#provider, this.#reasoningEffort);
    const runSignal = scope.signal ?? this.#input.signal;
    const retry = createModelStreamRetryPolicy({
      signal: runSignal,
      emit: this.#input.emitModelRetry,
    });
    const currentGeneration = () => this.recoveryBinding(undefined, binding.remoteCompaction?.binding ?? null);
    const generation = await currentGeneration();
    const stepNumber =
      _action.type === "resume-model" ? (scope.view.modelRuns[_action.modelRunId]?.ordinal ?? 0) : _action.stepNumber;
    const modelCatalog = await projectModelCatalog(this.#catalog, scope.view);
    const toolsContext = Object.fromEntries(
      Object.entries(this.#catalog.tools)
        .filter(([, definition]) => "contextSchema" in definition && definition.contextSchema)
        .map(([name]) => [name, this.#toolContext]),
    ) as InferToolSetContext<ResolvedCatalog["tools"]>;
    return {
      modelId: this.#provider.model,
      settingsRevision: Number(selected.revision),
      claim: async (modelRunId: string) =>
        this.#claimProviderBoundary(
          modelRunId,
          await this.recoveryBinding(undefined, binding.remoteCompaction?.binding ?? null),
        ),
      context: {
        generation,
        loadCheckpoint: () => loadContextCheckpoint(this.#input.lease.sessionId),
        validateGeneration: async () => assertContextGeneration(await currentGeneration(), generation),
        model: binding.model,
        limits: this.#provider,
        tools: modelCatalog.tools,
        instructions: this.#instructions,
        compactionRetry: retry,
        remoteCompaction: binding.remoteCompaction,
        onCompaction: this.#input.emitContextCompaction,
        fileOptions: this.#fileProjection(runSignal),
        onUsage: (tokens: number, compacted: boolean) =>
          this.#input.emitContextUsage?.(tokens, this.#provider, compacted),
      },
      invoke: async (
        messages: ModelMessage[],
        signal: AbortSignal,
        onOutput: (chunk: UIMessageChunk) => void,
      ): Promise<RuntimeModelRunResult> => {
        const runSignal = signal ?? this.#input.signal;
        const modelRetry = createModelStreamRetryPolicy({
          signal: runSignal,
          emit: this.#input.emitModelRetry,
        });
        return executeSessionModelRun({
          sessionId: this.#input.lease.sessionId,
          turnId: this.#input.lease.runId,
          stepNumber,
          messages,
          signal: runSignal,
          publishChunk: this.#input.publishModelChunk,
          onOutput,
          experimentalSandbox: this.#sandbox,
          modelRun: {
            id: "chat-agent-model-run",
            model: binding.model,
            instructions: this.#instructions,
            maxOutputTokens: this.#provider.maxOutputTokens,
            maxRetries: 0,
            middleware: [modelRetry.middleware],
            tools: modelCatalog.tools,
            activeTools: modelCatalog.activeTools,
            toolOrder: modelCatalog.toolOrder,
            toolsContext: toolsContext as never,
          },
          publish: async ({ result, preview, tools }) => {
            const published = createPublishedAgentPartStream({
              modelStream: result.stream,
              steeringParts: new Map(),
              tools,
              originalMessages: [...this.#input.originalMessages],
              assistantMessageId: this.#input.assistantMessageId,
              publicationContext: {
                modelRunOrdinal: stepNumber,
                runId: this.#input.lease.runId,
                attemptEpoch: this.#input.lease.attemptEpoch.toString(),
                sessionId: this.#input.lease.sessionId,
                signal: runSignal,
                stageWorkspaceFile: (file, content, active) => this.#sandbox.stagePublishedFile(file, content, active),
              },
              onError: (error) => (error instanceof Error ? error.message : String(error)),
            });
            await Promise.all([preview.publish(published.stream, signal), published.end]);
          },
          onModelEnd: (step) =>
            this.#input.onModelEnd?.({
              finishReason: step.finishReason,
              usage: step.usage,
              provider: this.#provider,
            }),
        });
      },
    };
  }

  #renderInstructions(view: SessionProgramScope["view"]): string {
    return buildInstructionPlan({
      input: {
        ...this.#input.instructionInput,
        activatedSkill: this.#catalog.activatedSkill,
        agentRole: resolveAgentInstructionRole(view),
      },
      contributions: this.#catalog.contributions,
      environment: this.#catalog.environment,
    }).render();
  }

  #claimProviderBoundary(modelRunId: string, binding: ContextProjectionBinding): Promise<void> {
    const stepIndex = this.#providerBoundaryOrdinal++;
    return this.#input.persistModelRunBoundary({
      stepIndex,
      modelRunId,
      binding,
      provider: this.#provider,
      settings: this.#preparedSettings,
    });
  }

  async #runPolicyReviewModel<T extends { readonly usage: unknown }>(
    request: ApprovalReviewRequest,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const { view } = await this.#input.session.load();
    const selected = await this.#callSettings(view, request.toolCallId);
    const changeId = `policy-review_${canonicalDigest({
      action: request.action,
      callId: request.toolCallId,
      category: request.category,
      policyRevision: request.action.policyRevision,
      reason: request.reason,
      turnId: this.#input.lease.runId,
    })}`;
    const context = new RuntimeContextChangeExecution(
      this.#input.session.forTurnAttempt(this.#input.lease.runId, Number(this.#input.lease.attemptEpoch)),
      changeId,
      this.#input.lease.runId,
      { kind: "policy-review" },
    );
    const tracked = await context.runModel({
      modelId: this.#provider.model,
      settingsRevision: Number(selected.revision),
      claim: async (modelRunId) => this.#claimProviderBoundary(modelRunId, await this.recoveryBinding()),
      invoke: async () => {
        const value = await invoke();
        return { usage: runtimeTokenUsage(value.usage), value };
      },
    });
    return tracked.value;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const results = await Promise.allSettled([this.#sandbox.dispose(), this.#catalog.dispose()]);
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length > 0) throw new AggregateError(failures, "Cloud Kernel Host cleanup failed");
  }

  #fileProjection(signal: AbortSignal) {
    const sessionId = this.#input.lease.sessionId;
    return modelAttachmentProjection(
      (messages) =>
        transformFilePartsForModel(
          messages,
          {
            sessionId,
            supportsImageInput: this.#provider.supportsImageInput,
            signal,
          },
          undefined,
          undefined,
          async (id, ref) => {
            const file = await getSessionAttachment(id, ref);
            await this.#sandbox.stageAttachment(file, signal);
            return file;
          },
        ),
      (ref) => sessionFileUrl(sessionId, ref),
    );
  }
}
