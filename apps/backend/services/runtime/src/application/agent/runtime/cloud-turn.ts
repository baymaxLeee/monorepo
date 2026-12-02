import type { LanguageModelV4Middleware } from "@ai-sdk/provider";
import type { InferToolSetContext } from "@ai-sdk/provider-utils";
import {
  type TurnScope,
  appendWorkspaceChangeEvent,
  buildInstructionPlan,
  type RuntimeTurnSettings,
  transformToolPreservingCaller,
  isToolOutcome,
  toolPolicyFromMetadata,
  createModelStreamRetryPolicy,
  EMPTY_RUNTIME_TOKEN_USAGE,
  finalizeSessionContext,
  rebaseSessionContextSnapshot,
  StoredResponseChain,
} from "@repo/agent-runtime";
import { InvalidToolInputError } from "ai";
import type { ToolSet } from "ai";

import { agentModelTelemetry, finishSpan, runWithActiveSpan, startSpan } from "#runtime/foundation";

import { getServerSettings } from "../../../config/server.js";
import { resolveStepProvider } from "../../../infrastructure/clients/step-provider.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { createInferenceModel } from "../../inference/provider.js";
import { RunSandbox } from "../adapters/cloud-sandbox.js";
import { createRuntimePortableToolModel } from "../adapters/core-tools.js";
import { estimateSessionContext, type ContextEstimate } from "../context/context-snapshot.js";
import {
  captureModelStepContext,
  finishModelStep,
  extractUsageTokens,
  recordRejectedToolCall,
  recordToolEnd,
  sanitizeToolInput,
  startModelStep,
} from "../observability/lifecycle.js";
import { assertRunLease, claimToolEffect, type ToolEffectClaim } from "../runs/repository.js";
import type { ToolCatalog } from "../tools/catalog.js";
import type { AgentRuntimeContext, CloudTurnInput } from "./types.js";

function observe(label: string, operation: Promise<void>): Promise<void> {
  return operation.catch((error) => {
    logger.error({ err: error }, `${label} failed`);
  });
}

type ExecutableTool = ToolSet[string] & {
  execute: (...args: unknown[]) => unknown;
};

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value != null && typeof value === "object" && Symbol.asyncIterator in value;
}

function toolCallIdFromOptions(options: unknown): string | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const value = options as { toolCall?: unknown; toolCallId?: unknown };
  if (typeof value.toolCallId === "string") {
    return value.toolCallId;
  }
  if (value.toolCall && typeof value.toolCall === "object") {
    const toolCallId = (value.toolCall as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId === "string") {
      return toolCallId;
    }
  }
  return undefined;
}

export interface ActiveToolWrapperDependencies {
  assertRunLease: typeof assertRunLease;
  claimToolEffect: (input: Parameters<typeof claimToolEffect>[0]) => Promise<ToolEffectClaim>;
}

const activeToolWrapperDependencies: ActiveToolWrapperDependencies = {
  assertRunLease,
  claimToolEffect,
};

export function withActiveToolSpans(
  tools: ToolSet,
  toolSpans: Map<string, ReturnType<typeof startSpan>>,
  ownedToolEffects: Set<string>,
  input: Pick<CloudTurnInput, "signal" | "runId" | "attemptEpoch">,
  sourceStep: () => { attemptEpoch: bigint; stepIndex: number },
  dependencies: ActiveToolWrapperDependencies = activeToolWrapperDependencies,
): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      if (!("execute" in definition) || typeof definition.execute !== "function") {
        return [name, definition];
      }
      return [
        name,
        transformToolPreservingCaller(definition, (candidate) => {
          const execute = (candidate as ExecutableTool).execute;
          const prepareExecution = async (args: unknown[]) => {
            input.signal?.throwIfAborted();
            await dependencies.assertRunLease({ runId: input.runId, attemptEpoch: input.attemptEpoch });
            input.signal?.throwIfAborted();
            const toolCallId = toolCallIdFromOptions(args[1]);
            if (!toolCallId) return { toolCallId };
            const issuingStep = sourceStep();
            const effect = await dependencies.claimToolEffect({
              runId: input.runId,
              attemptEpoch: input.attemptEpoch,
              sourceAttemptEpoch: issuingStep.attemptEpoch,
              toolCallId,
              toolName: name,
              toolInput: args[0],
              observedToolInput: sanitizeToolInput(name, args[0]),
              stepIndex: issuingStep.stepIndex,
            });
            if (effect.state === "execute") ownedToolEffects.add(toolCallId);
            return { toolCallId, effect };
          };
          const invoke = (args: unknown[], toolCallId?: string) => {
            const span = toolCallId ? toolSpans.get(toolCallId) : undefined;
            return span ? runWithActiveSpan(span, () => execute(...args)) : execute(...args);
          };
          const streaming = toolPolicyFromMetadata(candidate.metadata)?.streaming === true;
          return {
            ...candidate,
            execute: streaming
              ? (...args: unknown[]) =>
                  (async function* () {
                    const { toolCallId, effect } = await prepareExecution(args);
                    if (effect?.state === "replay") {
                      yield effect.output;
                      return;
                    }
                    const result = invoke(args, toolCallId);
                    if (!isAsyncIterable(result)) {
                      throw new Error(`streaming tool ${name} did not synchronously return an AsyncIterable`);
                    }
                    yield* result;
                  })()
              : async (...args: unknown[]) => {
                  const { toolCallId, effect } = await prepareExecution(args);
                  if (effect?.state === "replay") return effect.output;
                  return await invoke(args, toolCallId);
                },
          } satisfies ExecutableTool;
        }),
      ];
    }),
  );
}

export async function prepareCloudTurn(input: CloudTurnInput, toolCatalog: ToolCatalog, scope: TurnScope) {
  let provider = input.provider;
  let { reasoningEffort, authorizationMode } = input;
  let settingsRevision = input.stepSettings.snapshot().revision;
  const loadSkillBody = input.loadSkillBody;
  const loadSkillFile = input.loadSkillFile;
  const skillSource = {
    skills: loadSkillBody
      ? (input.skills ?? []).map((skill) => ({
          ...skill,
          loadBody: () => loadSkillBody(skill.id),
          ...(loadSkillFile ? { loadFile: (path: string) => loadSkillFile(skill.id, path) } : {}),
        }))
      : [],
    activeSkillName: input.activeSkillName,
  };
  const resolvedTools = await toolCatalog.resolve(
    {
      turnId: input.runId,
      threadId: input.sessionId,
      signal: input.signal,
    },
    {
      textProvider: provider,
      media: input.media,
    },
    input.pluginSnapshot,
    skillSource,
    input.authorizationMode,
    input.continuation,
    { uiAgent: input.client?.uiAgent === "ui-sdk" },
    { loadedTools: input.loadedToolNames, permissionHistory: input.permissionHistory },
  );
  scope.defer(resolvedTools.dispose);
  const { tools } = resolvedTools;
  const toolContext = {
    runId: input.runId,
    attemptEpoch: input.attemptEpoch.toString(),
    sessionId: input.sessionId,
    media: input.media,
  };
  const toolsContext = Object.fromEntries(
    Object.entries(tools)
      .filter(([, definition]) => "contextSchema" in definition && definition.contextSchema)
      .map(([name]) => [name, toolContext]),
  ) as unknown as InferToolSetContext<typeof tools>;
  let currentStepNumber = 0;
  let currentToolStep = input.continuationToolStep ?? { attemptEpoch: input.attemptEpoch, stepIndex: 0 };
  const contextEstimates = new Map<number, ContextEstimate>();
  const modelStepSpans = new Map<number, ReturnType<typeof startSpan>>();
  const toolSpans = new Map<string, ReturnType<typeof startSpan>>();
  const ownedToolEffects = new Set<string>();
  const instrumentedTools = withActiveToolSpans(tools, toolSpans, ownedToolEffects, input, () => currentToolStep);

  // Stable workspace restore/persistence is host-owned; model-selected permissions
  // apply only to model-visible commands and file tools.
  const sandbox = new RunSandbox(
    toolContext,
    undefined,
    input.signal,
    resolvedTools.permissionProfile,
    resolvedTools.processManager,
  );
  scope.defer(() => sandbox.dispose());
  await sandbox.observeWorkspaceBaseline();
  const runtimeContext: AgentRuntimeContext = {
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    sessionId: input.sessionId,
    media: input.media,
  };
  const renderInstructions = () =>
    buildInstructionPlan({
      input: { ...input.instructionInput, activatedSkill: resolvedTools.activatedSkill },
      contributions: resolvedTools.contributions,
      environment: resolvedTools.environment,
    }).render();
  let instructions = renderInstructions();
  let providerBinding = createInferenceModel(provider, input.reasoningEffort);
  const providerModel = providerBinding.model;
  let compactionModel = createInferenceModel(provider, input.reasoningEffort, "stateless").model;
  let responseChain = new StoredResponseChain(providerBinding.continuation, {
    previousResponseId: input.previousResponseId,
    resetReason: input.previousResponseResetReason,
  });
  const modelRetry = createModelStreamRetryPolicy({
    signal: input.signal,
    emit: (event) => input.onModelRetry?.(event),
  });
  const { toolOrder, toolSources } = resolvedTools;
  let latestContextSnapshot: ReturnType<typeof finalizeSessionContext> | undefined;
  const publishContextSnapshot = (snapshot: ReturnType<typeof finalizeSessionContext>, estimated: boolean) => {
    if (!snapshot) return;
    latestContextSnapshot = snapshot;
    input.onContextUsage?.({ snapshot, estimated });
  };
  const contextCaptureMiddleware: LanguageModelV4Middleware = {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const contextEstimate = estimateSessionContext({
        prompt: params.prompt,
        tools: params.tools,
        toolSources,
      });
      contextEstimates.set(currentStepNumber, contextEstimate);
      const contextSnapshot = finalizeSessionContext(contextEstimate, EMPTY_RUNTIME_TOKEN_USAGE);
      publishContextSnapshot(contextSnapshot, true);
      await observe(
        "capture model context",
        captureModelStepContext({
          runId: input.runId,
          attemptEpoch: input.attemptEpoch,
          stepNumber: currentStepNumber,
          contextEstimate,
        }),
      );
      const stateless = params.prompt.some((message) => providerBinding.remoteCompaction?.isMessage(message) ?? false);
      // The retained SDK messages stay complete, even when the wire request is incremental.
      return responseChain.prepareCall(params, { stateless });
    },
  };
  const toolApprovalSecret = getServerSettings().toolApprovalSecret;
  const settings: RuntimeTurnSettings<AgentRuntimeContext> & { tools: ToolSet; instructions: string } = {
    id: "chat-agent",
    model: providerModel,
    compactionModel,
    telemetry: agentModelTelemetry(),
    middleware: [contextCaptureMiddleware, modelRetry.middleware],
    instructions,
    maxOutputTokens: provider.maxOutputTokens,
    maxRetries: 0,
    tools: instrumentedTools,
    // The catalog is dynamic, so its string-keyed ToolSet cannot retain the caller-name literal type.
    experimental_toolCallers: resolvedTools.toolCallers as never,
    activeTools: resolvedTools.activeTools,
    toolOrder,
    toolApproval: resolvedTools.toolApproval,
    repairToolCall: async ({ toolCall, error }) => {
      await observe(
        "record rejected tool call",
        recordRejectedToolCall({
          runId: input.runId,
          attemptEpoch: input.attemptEpoch,
          toolCallId: toolCall.toolCallId,
          stepNumber: currentStepNumber,
          toolName: toolCall.toolName,
          toolInput: toolCall.input,
          code: InvalidToolInputError.isInstance(error) ? "INVALID_TOOL_INPUT" : "NO_SUCH_TOOL",
          error,
        }),
      );
      return null;
    },
    prepareCall: (settings) => Object.assign({}, settings, { experimental_toolApprovalSecret: toolApprovalSecret }),
    contextLimits: provider,
    compactionRetry: modelRetry,
    remoteCompaction: providerBinding.remoteCompaction,
    onCompactionUsage: input.onCompactionUsage,
    onContextUsage: (activeContextTokens) => {
      publishContextSnapshot(
        rebaseSessionContextSnapshot(latestContextSnapshot ?? undefined, activeContextTokens),
        true,
      );
    },
    onCompaction: input.onCompaction,
    onHistoryReplacement: () => {
      responseChain.reset("history_replaced");
    },
    captureStep: async () => {
      const next = input.stepSettings.snapshot();
      settingsRevision = next.revision;
      const changedProvider = next.providerId !== provider.id || next.model !== provider.model;
      const changedModel = changedProvider || next.reasoningEffort !== reasoningEffort;
      if (changedProvider) {
        provider = await resolveStepProvider(input.sessionId, next.providerId, scope.signal);
        if (provider.model !== next.model) throw new Error("Selected model changed before step authorization");
      }
      if (changedModel) {
        reasoningEffort = next.reasoningEffort as typeof reasoningEffort;
        resolvedTools.setModel(createRuntimePortableToolModel(provider, reasoningEffort));
        providerBinding = createInferenceModel(provider, reasoningEffort);
        compactionModel = createInferenceModel(provider, reasoningEffort, "stateless").model;
        if (changedProvider)
          responseChain = new StoredResponseChain(providerBinding.continuation, { resetReason: "model_changed" });
      }
      if (next.authorizationMode !== authorizationMode) {
        authorizationMode = next.authorizationMode;
        sandbox.setHelperPermissionProfile(await resolvedTools.activateAuthorizationMode(authorizationMode));
        instructions = renderInstructions();
      }
      scope.signal.throwIfAborted();
      input.onThreadSettingsApplied?.(next);
      return {
        model: providerBinding.model,
        contextLimits: provider,
        compactionModel,
        remoteCompaction: providerBinding.remoteCompaction,
        instructions,
        replayInitialMessages: changedProvider ? await input.replayInitialMessages?.(provider) : undefined,
      };
    },
    prepareStep: async ({ messages }) => {
      const changes = (await sandbox.consumeExternalFileChanges()).map((change) => change.path);
      return { messages: appendWorkspaceChangeEvent(messages, changes) };
    },
    // Generic ToolSet context requirements are conditional; the catalog still builds the inferred context map above.
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
    toolsContext: toolsContext as never,
    runtimeContext,
    onStepStart: (event) => {
      currentStepNumber = event.stepNumber;
      currentToolStep = { attemptEpoch: input.attemptEpoch, stepIndex: currentStepNumber };
      modelStepSpans.set(
        currentStepNumber,
        startSpan("agent.model_step", {
          "agent.run_id": input.runId,
          "agent.session_id": input.sessionId,
          "agent.step_number": currentStepNumber,
          "gen_ai.request.model": provider.model,
        }),
      );
      return startModelStep({
        runId: input.runId,
        attemptEpoch: input.attemptEpoch,
        settingsRevision,
        stepNumber: currentStepNumber,
        recoveryExecution: {
          reasoningEffort,
          authorizationMode,
          instructions: instructions ?? null,
          providerBinding: {
            id: provider.id,
            model: provider.model,
            baseUrl: provider.baseUrl,
            contextWindow: provider.contextWindow,
            maxOutputTokens: provider.maxOutputTokens,
            supportsImageInput: provider.supportsImageInput,
            providerKind: provider.providerKind,
          },
        },
      });
    },
    onStepEnd: (event) => {
      const contextEstimate = contextEstimates.get(currentStepNumber);
      contextEstimates.delete(currentStepNumber);
      const contextUsage = extractUsageTokens(event.usage);
      const completedResponse = responseChain.complete(event);
      const contextSnapshot = finalizeSessionContext(contextEstimate, contextUsage);
      publishContextSnapshot(contextSnapshot, !(contextUsage.inputTokens != null && contextUsage.inputTokens > 0));
      const span = modelStepSpans.get(currentStepNumber);
      if (span) {
        modelStepSpans.delete(currentStepNumber);
        const tokens = extractUsageTokens(event.usage);
        const performance =
          event.performance && typeof event.performance === "object"
            ? (event.performance as Record<string, unknown>)
            : {};
        finishSpan(span, {
          "gen_ai.response.finish_reasons": [event.finishReason],
          "gen_ai.usage.input_tokens": tokens.inputTokens,
          "gen_ai.usage.output_tokens": tokens.outputTokens,
          "gen_ai.usage.total_tokens": tokens.totalTokens,
          "agent.tool_call_count": event.toolCalls.length,
          "agent.model_step.duration_ms": performance.totalDurationMs,
          "agent.response_continuation.mode": completedResponse.continuation.mode,
          "agent.response_continuation.reset_reason": completedResponse.continuation.resetReason,
        });
      }
      return observe(
        "finish model step",
        finishModelStep({
          runId: input.runId,
          attemptEpoch: input.attemptEpoch,
          stepNumber: currentStepNumber,
          finishReason: event.finishReason,
          usage: event.usage,
          toolCallCount: event.toolCalls.length,
          performance: event.performance,
          response: event.response,
          providerMetadata: event.providerMetadata,
          responseId: completedResponse.responseId,
          parentResponseId: completedResponse.parentResponseId,
          responseBinding: providerBinding.continuation.binding,
          continuation: completedResponse.continuation,
          contextEstimate,
        }),
      );
    },
    onToolExecutionStart: (event) => {
      toolSpans.set(
        event.toolCall.toolCallId,
        startSpan("agent.tool_call", {
          "agent.run_id": input.runId,
          "agent.step_number": currentStepNumber,
          "agent.tool_call_id": event.toolCall.toolCallId,
          "agent.tool_name": event.toolCall.toolName,
        }),
      );
    },
    onToolExecutionEnd: (event) => {
      const executionSucceeded = event.toolOutput.type === "tool-result";
      const outcome = executionSucceeded && isToolOutcome(event.toolOutput.output) ? event.toolOutput.output : null;
      const semanticSuccess = executionSucceeded && outcome?.ok !== false;
      const failure = executionSucceeded ? (outcome?.ok === false ? outcome.error : undefined) : event.toolOutput.error;
      const span = toolSpans.get(event.toolCall.toolCallId);
      if (span) {
        toolSpans.delete(event.toolCall.toolCallId);
        finishSpan(
          span,
          {
            "agent.tool_success": semanticSuccess,
            "agent.tool_duration_ms": event.toolExecutionMs,
            ...(outcome ? { "agent.tool_outcome_status": outcome.status } : {}),
            ...(outcome && outcome.ok === false ? { "agent.tool_retryable": outcome.error.retryable } : {}),
          },
          failure,
        );
      }
      if (!ownedToolEffects.delete(event.toolCall.toolCallId)) return;
      return observe(
        "finish tool",
        recordToolEnd({
          runId: input.runId,
          attemptEpoch: input.attemptEpoch,
          toolCallId: event.toolCall.toolCallId,
          toolName: event.toolCall.toolName,
          success: executionSucceeded,
          output: executionSucceeded ? event.toolOutput.output : undefined,
          error: executionSucceeded ? undefined : event.toolOutput.error,
          durationMs: event.toolExecutionMs,
        }),
      );
    },
  };
  return {
    settings,
    sandbox,
    host: {
      sandbox,
      activeProvider: () => provider,
      activeInstructions: () => instructions,
      catalogDigest: resolvedTools.catalogDigest,
      responseLineage: () => responseChain.lineage(),
    },
  };
}
