import type { InferToolSetContext, ToolResultOutput } from "@ai-sdk/provider-utils";
import {
  assertPermittedAction,
  buildInstructionPlan,
  callModelRun,
  canonicalDigest,
  permissionProfileIdForAuthorizationMode,
  createModelRun,
  createModelStreamRetryPolicy,
  freezeProviderOptions,
  providerToolSettlements,
  freezeToolResultOutput,
  isToolOutcome,
  projectSessionModelMessages,
  projectSessionUIMessages,
  modelRunOutcome,
  ModelRunPreview,
  RuntimeContextChangeExecution,
  SessionExecution,
  sandboxDeniedSettlement,
  toolPolicyFromMetadata,
  runtimeTokenUsage,
  type ContextCompactionEvent,
  type AgentToolManifest,
  type ApprovalReviewRequest,
  type ErrorInfo,
  type ExecutionPermit,
  type RuntimeModelRunResult,
  type ModelRetryEvent,
  type RuntimeRecordedCall,
  type RuntimeRecordedContent,
  type SessionCallPlan,
  type SessionHostPorts,
  type SessionProgramScope,
  type StoredRuntimeSession,
  type Usage,
} from "@repo/agent-runtime";
import type { InstructionInput } from "@repo/agent-runtime";
import type { ModelMessage, ToolSet, UIMessage, UIMessageChunk } from "ai";

import type { ReasoningEffort } from "#runtime/provider-model";

import { storageClient } from "../../../infrastructure/clients/storage.js";
import { createInferenceModel } from "../../inference/provider.js";
import type { ModelRunSettings, ModelRunSettingsReader } from "../../model-run-settings.js";
import { getSessionAttachment, getSessionFile } from "../../session-files.js";
import { RunSandbox } from "../adapters/cloud-sandbox.js";
import { sessionFileIdFromUrl } from "../context/file-parts.js";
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
import { generateConversationTitle, conversationTitlePart, type ConversationTitlePart } from "../title/generator.js";
import type { ToolCatalog } from "../tools/catalog.js";
import type { RuntimeProviderCapability, TurnCapabilities } from "./capabilities.js";
import { currentModelRunSettings, type RunLeaseToken } from "./physical.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

type ResolvedCatalog = Awaited<ReturnType<ToolCatalog["resolve"]>>;

interface ModelStepEvent {
  readonly content: readonly any[];
  readonly finishReason: string;
  readonly response: { readonly id: string };
  readonly usage: unknown;
}

export interface CloudKernelHostInput {
  readonly session: StoredRuntimeSession;
  readonly lease: RunLeaseToken;
  readonly provider: RuntimeProviderCapability;
  readonly capabilities: TurnCapabilities;
  readonly authorizationMode: Parameters<ToolCatalog["resolve"]>[4];
  readonly modelRunSettings: ModelRunSettingsReader;
  readonly pluginSnapshot: Parameters<ToolCatalog["resolve"]>[2];
  readonly instructionInput: InstructionInput;
  readonly activeSkillName?: string | null;
  readonly loadedToolNames?: readonly string[];
  readonly delegation: Parameters<ToolCatalog["resolve"]>[1]["delegation"];
  readonly toolCatalog: ToolCatalog;
  readonly signal: AbortSignal;
  readonly originalMessages: readonly AnyUIMessage[];
  readonly assistantMessageId: string;
  readonly conversationTitle?: {
    readonly userText: string;
    emit(part: ConversationTitlePart): void;
  };
  readonly publishModelChunk: (chunk: UIMessageChunk) => void;
  readonly emitModelRetry: (event: ModelRetryEvent) => void;
  readonly emitContextUsage?: (
    activeContextTokens: number,
    provider: RuntimeProviderCapability,
    compacted: boolean,
  ) => void;
  readonly emitContextCompaction?: (event: ContextCompactionEvent) => void;
  readonly expectedContextGeneration?: ExpectedContextGeneration;
  persistModelRunBoundary(input: {
    readonly stepIndex: number;
    readonly modelRunId: string;
    readonly binding: ContextProjectionBinding;
  }): Promise<void>;
  readonly onModelEnd?: (input: {
    readonly finishReason: string;
    readonly usage: unknown;
    readonly provider: RuntimeProviderCapability;
  }) => void | Promise<void>;
}

function errorInfo(error: unknown, code = "TOOL_EXECUTION_FAILED"): ErrorInfo {
  return error instanceof Error
    ? { code, message: error.message, name: error.name }
    : { code, message: typeof error === "string" ? error : String(error) };
}

function runtimeUsage(usage: unknown): Usage {
  const source = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const input = source.inputTokenDetails as Record<string, unknown> | undefined;
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    inputTokens: number(source.inputTokens),
    outputTokens: number(source.outputTokens),
    cacheReadTokens: number(input?.cacheReadTokens),
    cacheWriteTokens: number(input?.cacheWriteTokens),
  };
}

function effectClass(manifest: AgentToolManifest): "read" | "write" | "destructive" | "unknown" {
  switch (manifest.policy.effect) {
    case "none":
    case "read":
      return "read";
    case "add":
    case "update":
    case "write":
      return "write";
    case "destructive":
      return "destructive";
    default:
      return "unknown";
  }
}

async function modelOutputForTool(definition: ToolSet[string], toolCallId: string, input: unknown, output: unknown) {
  const converted = definition.toModelOutput
    ? await definition.toModelOutput({ toolCallId, input, output })
    : typeof output === "string"
      ? ({ type: "text", value: output } satisfies ToolResultOutput)
      : ({ type: "json", value: output as never } satisfies ToolResultOutput);
  return freezeToolResultOutput(converted);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value;
}

/** Cloud owns transports and resources only. Every semantic decision and fact
 * is delegated to SessionProgram and SessionExecution. */
export class CloudKernelHost implements SessionHostPorts, AsyncDisposable {
  readonly #input: CloudKernelHostInput;
  readonly #catalog: ResolvedCatalog;
  readonly #sandbox: RunSandbox;
  readonly #instructions: string;
  readonly #toolContext: Record<string, unknown>;
  #provider: RuntimeProviderCapability;
  #reasoningEffort: ReasoningEffort;
  #preparedSettings: ModelRunSettings;
  #providerBoundaryOrdinal = 0;
  readonly #policyReviewChangeIds = new Map<string, string>();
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
        loadedTools: input.loadedToolNames,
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
      if (Object.values((await input.session.load()).view.tasks).some((task) => task.status === "running")) {
        await sandbox.ensure(input.signal);
      }
      const instructions = buildInstructionPlan({
        input: { ...input.instructionInput, activatedSkill: catalog.activatedSkill },
        contributions: catalog.contributions,
        environment: catalog.environment,
      }).render();
      host = new CloudKernelHost(input, catalog, sandbox, instructions, toolContext);
      if (input.expectedContextGeneration)
        assertContextGeneration(await host.recoveryBinding(), input.expectedContextGeneration);
      return host;
    } catch (error) {
      await Promise.allSettled([sandbox.dispose(), catalog.dispose()]);
      throw error;
    }
  }

  get titleModel() {
    const title = this.#input.conversationTitle;
    if (!title || title.userText.trim().length < 2) return undefined;
    return {
      modelId: this.#provider.model,
      settingsRevision: Number(this.#input.modelRunSettings.snapshot().revision),
      claim: async (modelRunId: string) => this.#claimProviderBoundary(modelRunId, await this.recoveryBinding()),
      invoke: () =>
        generateConversationTitle({ provider: this.#provider, userText: title.userText, signal: this.#input.signal }),
      publish: (value: string) => title.emit(conversationTitlePart(value)),
    };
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

  releaseWorkspaceForApproval() {
    return this.#sandbox.dispose();
  }

  async waitWithDelegatedEnvironment(scope: SessionProgramScope) {
    const stop = new AbortController();
    const signal = AbortSignal.any([this.#input.signal, stop.signal]);
    try {
      await this.#input.session.observeJournal(scope.view.position, signal, () => stop.abort());
      this.#input.signal.throwIfAborted();
    } finally {
      stop.abort();
    }
  }

  async bindExecution(
    turnId: string,
    view: SessionProgramScope["view"],
    callId?: string,
  ): Promise<{ readonly execution: SessionExecution }> {
    if (turnId !== this.#input.lease.runId) {
      throw new Error(`physical attempt ${this.#input.lease.runId} cannot execute Turn ${turnId}`);
    }
    const settings = await this.#callSettings(view, callId);
    return {
      execution: new SessionExecution(
        this.#input.session.forTurnAttempt(turnId, Number(this.#input.lease.attemptEpoch)),
        turnId,
        Number(this.#input.lease.attemptEpoch),
        this.#catalog.catalogDigest,
        `${settings.authorizationMode}:${settings.revision}`,
        permissionProfileIdForAuthorizationMode(settings.authorizationMode),
        await workspaceContentDigest(this.#input.lease.sessionId),
      ),
    };
  }

  async recoveryBinding(): Promise<ContextProjectionBinding> {
    const projection = await this.#input.session.load();
    const messages = projectSessionUIMessages(projection.view) as AnyUIMessage[];
    return resolveContextProjectionBinding({
      sessionId: this.#input.lease.sessionId,
      historyRevision: projection.position,
      historyDigest: canonicalDigest(messages),
      instructionDigest: canonicalDigest(this.#instructions),
      toolCatalogDigest: this.#catalog.catalogDigest,
    });
  }

  async modelTransport(_action: Parameters<SessionHostPorts["modelTransport"]>[0], scope: SessionProgramScope) {
    const selected =
      _action.type === "resume-model"
        ? await this.#settingsAt(scope.view.modelRuns[_action.modelRunId]!.settingsRevision)
        : this.#input.modelRunSettings.snapshot();
    if (selected.providerId !== this.#provider.id || selected.model !== this.#provider.model) {
      throw new Error("model settings changed without renewing the admitted provider capability");
    }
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
    const [generation, stored] = await Promise.all([
      this.recoveryBinding(),
      loadContextCheckpoint(this.#input.lease.sessionId),
    ]);
    const stepNumber =
      _action.type === "resume-model" ? (scope.view.modelRuns[_action.modelRunId]?.ordinal ?? 0) : _action.stepNumber;
    const toolsContext = Object.fromEntries(
      Object.entries(this.#catalog.tools)
        .filter(([, definition]) => "contextSchema" in definition && definition.contextSchema)
        .map(([name]) => [name, this.#toolContext]),
    ) as InferToolSetContext<ResolvedCatalog["tools"]>;
    return {
      modelId: this.#provider.model,
      settingsRevision: Number(selected.revision),
      claim: async (modelRunId: string) => this.#claimProviderBoundary(modelRunId, await this.recoveryBinding()),
      context: {
        generation,
        stored,
        model: binding.model,
        limits: this.#provider,
        tools: this.#catalog.tools,
        instructions: this.#instructions,
        compactionRetry: retry,
        onCompaction: this.#input.emitContextCompaction,
        prepareRecent: (messages: AnyUIMessage[]) =>
          transformFilePartsForModel(messages, {
            sessionId: this.#input.lease.sessionId,
            supportsImageInput: this.#provider.supportsImageInput,
            signal: runSignal,
          }),
        onUsage: (tokens: number, compacted: boolean) =>
          this.#input.emitContextUsage?.(tokens, this.#provider, compacted),
      },
      invoke: async (
        messages: ModelMessage[],
        signal: AbortSignal,
        onOutput: () => void,
      ): Promise<RuntimeModelRunResult> => {
        let step: ModelStepEvent | undefined;
        const runSignal = signal ?? this.#input.signal;
        const modelRetry = createModelStreamRetryPolicy({
          signal: runSignal,
          emit: this.#input.emitModelRetry,
        });
        const agent = createModelRun({
          id: "chat-agent-model-run",
          model: binding.model,
          instructions: this.#instructions,
          maxOutputTokens: this.#provider.maxOutputTokens,
          maxRetries: 0,
          middleware: [modelRetry.middleware],
          tools: this.#catalog.tools,
          activeTools: this.#catalog.activeTools,
          toolOrder: this.#catalog.toolOrder,
          toolsContext: toolsContext as never,
          onStepEnd: (event) => {
            step = event as unknown as ModelStepEvent;
          },
        });
        const result = await agent.stream({
          messages,
          abortSignal: runSignal,
          experimental_sandbox: this.#sandbox,
        });
        const published = createPublishedAgentPartStream({
          modelStream: result.stream,
          steeringParts: new Map(),
          tools: agent.tools,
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
        const preview = new ModelRunPreview(
          `${this.#input.lease.runId}:model:${stepNumber}`,
          this.#input.publishModelChunk,
          onOutput,
        );
        await Promise.all([preview.publish(published.stream, signal), published.end]);
        if (step === undefined) throw new Error("single ModelRun ended without a provider step result");
        await this.#input.onModelEnd?.({
          finishReason: step.finishReason,
          usage: step.usage,
          provider: this.#provider,
        });
        return this.#recordedModelRun(stepNumber, step, preview);
      },
    };
  }

  #claimProviderBoundary(modelRunId: string, binding: ContextProjectionBinding): Promise<void> {
    const stepIndex = this.#providerBoundaryOrdinal++;
    return this.#input.persistModelRunBoundary({ stepIndex, modelRunId, binding });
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
    this.#policyReviewChangeIds.set(request.toolCallId, changeId);
    return tracked.value;
  }

  async planCall(callId: string, scope: SessionProgramScope): Promise<SessionCallPlan> {
    const call = scope.view.calls[callId];
    if (call === undefined) throw new Error(`Call ${callId} does not exist`);
    const manifest = this.#catalog.manifests.find((candidate) => candidate.name === call.capability.name);
    if (!manifest?.tool) throw new Error(`Call ${callId} targets unavailable tool ${call.capability.name}`);
    const definition = this.#catalog.tools[call.capability.name] as ToolSet[string] & {
      execute?: (input: unknown, options: Record<string, unknown>) => unknown;
    };
    if (
      typeof definition.execute !== "function" &&
      call.executionOwner !== "client" &&
      call.capability.name !== "request_permissions"
    ) {
      throw new Error(`Runtime Call ${callId} targets non-executable tool ${call.capability.name}`);
    }
    const settings = await this.#callSettings(scope.view, callId);
    const messages = await this.#modelMessages(scope);
    const atomic = await this.#catalog.executor.planCall(
      scope.view,
      callId,
      messages,
      `${settings.authorizationMode}:${settings.revision}`,
      settings.authorizationMode,
    );
    return {
      execution: {
        callId,
        ...(this.#policyReviewChangeIds.has(callId)
          ? { policyReviewChangeId: this.#policyReviewChangeIds.get(callId)! }
          : {}),
        authority: atomic.authority,
        action: atomic.action,
        effectClass: effectClass(manifest),
        operationId: atomic.operationId,
        policy: atomic.policyRevision,
        sandboxDenial: atomic.sandboxDenial,
      },
      decision: atomic.decision,
      effectInput: { toolName: call.capability.name, input: atomic.input },
      concurrency: manifest.planning.parallelizable === true ? "shared" : "exclusive",
      execute: async (permit: ExecutionPermit, signal?: AbortSignal) => {
        if (typeof definition.execute !== "function") {
          throw new Error(`Client Call ${callId} must be settled by an Interaction response`);
        }
        try {
          assertPermittedAction(permit, callId, atomic);
          const output = await this.#executeTool(definition, call.callId, atomic.input, messages, permit, signal);
          const modelOutput = await modelOutputForTool(definition, callId, atomic.input, output);
          const denial = sandboxDeniedSettlement(call.capability.name, output, atomic.sandboxDenial);
          if (denial !== undefined) return { callId, ...denial, modelOutput };
          const semanticError = isToolOutcome(output) && output.ok === false ? output.error : undefined;
          return {
            callId,
            outcome: semanticError === undefined ? "completed" : "failed",
            output,
            ...(semanticError === undefined
              ? {}
              : { error: { code: semanticError.code, message: semanticError.message } }),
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

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const results = await Promise.allSettled([this.#sandbox.dispose(), this.#catalog.dispose()]);
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length > 0) throw new AggregateError(failures, "Cloud Kernel Host cleanup failed");
  }

  async #modelMessages(scope: SessionProgramScope): Promise<readonly ModelMessage[]> {
    const signal = scope.signal ?? this.#input.signal;
    return projectSessionModelMessages(scope.view, {
      resolveFile: async (request) => {
        const value = request.value;
        const url =
          value && typeof value === "object" && "url" in value && typeof value.url === "string" ? value.url : undefined;
        const ref =
          request.source === "assistant" && url ? sessionFileIdFromUrl(url, this.#input.lease.sessionId) : request.ref;
        if (!ref) return undefined;
        const file =
          request.source === "assistant"
            ? await getSessionFile(this.#input.lease.sessionId, ref)
            : await getSessionAttachment(this.#input.lease.sessionId, ref);
        if (request.source === "user") await this.#sandbox.stageAttachment(file, signal);
        const stream = await storageClient().content({
          assetId: file.asset_id,
          revisionId: file.revision_id,
          signal,
        });
        return {
          data: new Uint8Array(await new Response(stream).arrayBuffer()),
          filename: request.filename,
          mediaType: request.mediaType,
        };
      },
    });
  }

  async #executeTool(
    definition: ToolSet[string] & { execute?: (input: unknown, options: Record<string, unknown>) => unknown },
    callId: string,
    input: unknown,
    messages: readonly ModelMessage[],
    permit: ExecutionPermit,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const execute = definition.execute;
    if (!execute) throw new Error(`Call ${callId} has no executor`);
    const result = execute(structuredClone(input), {
      abortSignal: signal,
      context: this.#toolContext,
      executionPermit: permit,
      experimental_sandbox: this.#sandbox,
      messages,
      toolCallId: callId,
    });
    if (!isAsyncIterable(result)) return await result;
    let terminal: unknown;
    for await (const output of result) terminal = output;
    return terminal;
  }

  #recordedModelRun(stepNumber: number, event: ModelStepEvent, preview: ModelRunPreview): RuntimeModelRunResult {
    const parts: NonNullable<RuntimeModelRunResult["parts"]>[number][] = [];
    let fileOrdinal = 0;
    const reasoning = preview.reasoningIds();
    const settlements = providerToolSettlements(event.content);
    for (const [ordinal, part] of event.content.entries()) {
      if (part.type === "tool-call") {
        const toolMetadata = part.toolMetadata ?? this.#catalog.tools[part.toolName]?.metadata;
        const policy = toolPolicyFromMetadata(toolMetadata);
        const call: RuntimeRecordedCall = {
          callId: part.toolCallId,
          executionOwner: part.providerExecuted ? "provider" : policy?.execution === "client" ? "client" : "runtime",
          input: part.input,
          inputError:
            part.dynamic === true && part.invalid === true ? errorInfo(part.error, "INVALID_TOOL_INPUT") : undefined,
          kind: "tool",
          label: part.title,
          name: part.toolName,
          ordinal,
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
                    sessionId: this.#input.lease.sessionId,
                    turnId: this.#input.lease.runId,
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
              kind: part.type,
              ordinal,
              partId:
                part.type === "reasoning"
                  ? reasoning.shift()!
                  : `${this.#input.lease.runId}:model:${stepNumber}:content:${ordinal}`,
              phase: "reply",
              providerOptions: freezeProviderOptions(part.providerMetadata),
              value: part.text,
            }
          : part.type === "file" || part.type === "reasoning-file"
            ? {
                kind: part.type,
                mediaType: part.file.mediaType,
                ordinal,
                partId: `${this.#input.lease.runId}:model:${stepNumber}:content:${ordinal}`,
                phase: "reply",
                providerOptions: freezeProviderOptions(part.providerMetadata),
                value: preview.file(fileOrdinal++),
              }
            : part.type === "source"
              ? {
                  kind: "source",
                  ordinal,
                  partId: `${this.#input.lease.runId}:model:${stepNumber}:content:${ordinal}`,
                  phase: "reply",
                  providerOptions: freezeProviderOptions(part.providerMetadata),
                  value: part,
                }
              : undefined;
      if (content !== undefined) parts.push({ type: "content", content });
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
