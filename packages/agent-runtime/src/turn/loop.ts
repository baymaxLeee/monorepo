import {
  addToolInputExamplesMiddleware,
  isLoopFinished,
  ToolLoopAgent,
  wrapLanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";

import { estimateModelContextTokens, resolveActiveContextTokens } from "../context/active-context.js";
import { compactTranscript, type RuntimeCompactionState } from "../context/compaction.js";
import type { RemoteCheckpoint } from "../context/remote-compaction.js";
import { compactBeforeSampling } from "../context/step-compaction.js";
import { activeContextTokensFromUsage, runtimeTokenUsage } from "../context/usage.js";
import { isUserInput } from "../context/user-retention.js";
import { isToolOutcome } from "../tools/core/outcome.js";
import type { RuntimeTurnSettings } from "./settings.js";

type AgentLoopSettings<C extends Record<string, unknown>> = RuntimeTurnSettings<C>;

/** Internal AI SDK adapter. Session and turn lifecycle belong to RuntimeTurn. */
export function createAgentLoop<C extends Record<string, unknown>>(
  options: AgentLoopSettings<C>,
  ownerSignal?: AbortSignal,
  openInputs?: () => Promise<void>,
) {
  const {
    middleware = [],
    prepareStep,
    compactionModel: initialCompactor,
    contextLimits: initialLimits,
    remoteCompaction: initialRemote,
    captureStep,
    onCompactionUsage,
    onContextUsage,
    onCompaction,
    compactionRetry,
    onHistoryReplacement,
    stepCheckpoint,
    terminalTools = [],
    stopWhen,
    ...settings
  } = options;
  // SDK tool callers and workspace notifications also use the user role.
  // Only the original transcript and delivered steering are user input.
  const userInputs = new WeakSet<ModelMessage>();
  let capturedNumber = -1;
  let captured: Awaited<ReturnType<NonNullable<typeof captureStep>>> | undefined;
  let previousModel = options.model;
  const wrap = (model: typeof options.model) =>
    wrapLanguageModel({ model, middleware: [addToolInputExamplesMiddleware(), ...middleware] });
  const terminal = new Set(terminalTools);
  const configuredStopConditions = Array.isArray(stopWhen) ? stopWhen : stopWhen ? [stopWhen] : [isLoopFinished()];
  const successfulTerminalBatch = ({
    steps,
  }: {
    steps: Array<{ toolResults: Array<{ toolName: string; output: unknown }> }>;
  }) => {
    const results = steps.at(-1)?.toolResults ?? [];
    return (
      results.length > 0 &&
      results.every(
        (result) =>
          terminal.has(result.toolName) && isToolOutcome(result.output) && result.output.status === "completed",
      )
    );
  };
  const prepareNextStep = async (step: Parameters<NonNullable<RuntimeTurnSettings<C>["prepareStep"]>>[0]) => {
    if (openInputs) await openInputs();
    if (step.stepNumber === 0) {
      for (const message of step.initialMessages) if (isUserInput(message)) userInputs.add(message);
    }
    for (const message of step.experimental_steeringMessages ?? []) userInputs.add(message);
    const newStep = capturedNumber !== step.stepNumber;
    if (captureStep && newStep) {
      previousModel = captured?.model ?? options.model;
      captured = await captureStep();
      capturedNumber = step.stepNumber;
    }
    if (captured?.replayInitialMessages) {
      const initial = captured.replayInitialMessages;
      for (const message of initial) if (isUserInput(message)) userInputs.add(message);
      const recordedResponses = step.steps.reduce((count, previous) => count + previous.response.messages.length, 0);
      const continuationResults = step.responseMessages.slice(0, step.responseMessages.length - recordedResponses);
      step = {
        ...step,
        messages: [
          ...initial,
          ...continuationResults,
          ...step.steps.flatMap((previous) => [
            ...(previous.experimental_steeringMessages ?? []),
            ...previous.response.messages,
          ]),
          ...(step.experimental_steeringMessages ?? []),
        ],
      };
    }
    // The SDK appends this step's steering as its final input suffix. Project
    // only prior history, then attach the actual messages in admission order.
    const steering = step.experimental_steeringMessages ?? [];
    const history = steering.length ? step.messages.slice(0, -steering.length) : step.messages;
    const hostPrepared = await prepareStep?.(
      steering.length ? { ...step, messages: history, experimental_steeringMessages: undefined } : step,
    );
    const projected = hostPrepared?.messages ?? history;
    const local = steering.length ? [...projected, ...steering] : projected;
    const prepared = captured
      ? {
          ...hostPrepared,
          model: wrap(captured.model),
          instructions: captured.instructions,
          maxOutputTokens: captured.contextLimits.maxOutputTokens,
        }
      : hostPrepared;
    const contextLimits = captured?.contextLimits ?? initialLimits;
    const compactionModel = captured?.compactionModel ?? initialCompactor;
    const remoteCompaction = captured ? captured.remoteCompaction : initialRemote;
    const latest = step.steps.at(-1);
    if (contextLimits && (latest || (captured && captured.model !== previousModel))) {
      let lastModelOutput = local.length - 1;
      while (lastModelOutput >= 0 && local[lastModelOutput]?.role !== "assistant") lastModelOutput--;
      let state: RuntimeCompactionState | RemoteCheckpoint | undefined;
      let toolCallIds: string[] = [];
      const previousActiveContextTokens =
        captured && captured.model !== previousModel
          ? undefined
          : (activeContextTokensFromUsage(runtimeTokenUsage(latest?.usage)) ?? undefined);
      const unreportedTokens =
        lastModelOutput >= 0 ? estimateModelContextTokens(local.slice(lastModelOutput + 1)) : undefined;
      const activeContextTokens = resolveActiveContextTokens({
        projectedTokens: estimateModelContextTokens(local),
        confirmedTokens: previousActiveContextTokens,
        unreportedTokens,
      });
      await onContextUsage?.(activeContextTokens);
      const bounded = await compactBeforeSampling({
        messages: local,
        protectedTailLength: steering.length,
        userInputs,
        limits: contextLimits,
        activeContextTokens,
        stepBoundary:
          stepCheckpoint &&
          ((messages, keep) => {
            const completed = new Set(
              step.steps.flatMap((completed) => completed.toolResults.map((result) => result.toolCallId)),
            );
            // End on a complete SDK tool response. The journal can then replay every later step.
            const boundary = messages.findIndex(
              (message, i) =>
                i + 1 >= keep &&
                message.role === "tool" &&
                message.content.length > 0 &&
                message.content.every((part) => part.type === "tool-result" && completed.has(part.toolCallId)),
            );
            if (boundary < 0) return keep;
            const end = messages[boundary]!;
            if (end.role === "tool")
              toolCallIds = end.content.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : []));
            return boundary + 1;
          }),
        compactRemote: remoteCompaction
          ? async (messages) => {
              state = (
                await remoteCompaction.compact({
                  messages,
                  tools: options.tools,
                  instructions: captured?.instructions ?? options.instructions,
                  signal: ownerSignal,
                  onUsage: onCompactionUsage,
                  retry: compactionRetry,
                })
              ).state;
              return remoteCompaction.message(state);
            }
          : undefined,
        summarize: async (transcript) => {
          state = (
            await compactTranscript({
              model: compactionModel ?? options.model,
              limits: contextLimits,
              transcript,
              signal: ownerSignal,
              onUsage: onCompactionUsage,
              retry: compactionRetry,
            })
          ).state;
          return state.summary;
        },
        onReplacement: async (retainedUser) => {
          ownerSignal?.throwIfAborted();
          if (stepCheckpoint && state && toolCallIds.length)
            await stepCheckpoint.save({
              assistantId: stepCheckpoint.assistantId,
              toolCallIds,
              retainUser:
                !!retainedUser && (captured?.replayInitialMessages ?? step.initialMessages).includes(retainedUser),
              compacted: state,
            });
        },
        onCompaction,
      });
      if (bounded !== local) {
        onHistoryReplacement?.();
        return { ...prepared, messages: bounded };
      }
    }
    return { ...prepared, messages: local };
  };
  return new ToolLoopAgent<never, ToolSet, C>({
    stopWhen: terminal.size > 0 ? [...configuredStopConditions, successfulTerminalBatch] : configuredStopConditions,
    ...settings,
    id: settings.id ?? "runtime-agent",
    model: wrap(options.model),
    toolOrder: settings.toolOrder ?? Object.keys(settings.tools ?? {}).sort(),
    prepareStep: prepareNextStep,
  });
}
