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
    compactionModel,
    contextLimits,
    remoteCompaction,
    onCompactionUsage,
    onContextUsage,
    onCompaction,
    compactionRetry,
    onHistoryReplacement,
    stepCheckpoint,
    ...settings
  } = options;
  // SDK tool callers and workspace notifications also use the user role.
  // Only the original transcript and delivered steering are user input.
  const userInputs = new WeakSet<ModelMessage>();
  const prepareNextStep = async (step: Parameters<NonNullable<RuntimeTurnSettings<C>["prepareStep"]>>[0]) => {
    if (openInputs) await openInputs();
    if (step.stepNumber === 0) {
      for (const message of step.initialMessages) if (isUserInput(message)) userInputs.add(message);
    }
    for (const message of step.experimental_steeringMessages ?? []) userInputs.add(message);
    // The SDK appends this step's steering as its final input suffix. Project
    // only prior history, then attach the actual messages in admission order.
    const steering = step.experimental_steeringMessages ?? [];
    const history = steering.length ? step.messages.slice(0, -steering.length) : step.messages;
    const prepared = await prepareStep?.(
      steering.length ? { ...step, messages: history, experimental_steeringMessages: undefined } : step,
    );
    const projected = prepared?.messages ?? history;
    const local = steering.length ? [...projected, ...steering] : projected;
    const latest = step.steps.at(-1);
    if (contextLimits && latest) {
      let lastModelOutput = local.length - 1;
      while (lastModelOutput >= 0 && local[lastModelOutput]?.role !== "assistant") lastModelOutput--;
      let state: RuntimeCompactionState | RemoteCheckpoint | undefined;
      let toolCallIds: string[] = [];
      const previousActiveContextTokens = activeContextTokensFromUsage(runtimeTokenUsage(latest.usage)) ?? undefined;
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
                  instructions: options.instructions,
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
              retainUser: !!retainedUser && step.initialMessages.includes(retainedUser),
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
    return { ...prepared, ...(prepared?.messages && { messages: local }) };
  };
  return new ToolLoopAgent<never, ToolSet, C>({
    stopWhen: isLoopFinished(),
    ...settings,
    id: settings.id ?? "runtime-agent",
    model: wrapLanguageModel({
      model: options.model,
      middleware: [addToolInputExamplesMiddleware(), ...middleware],
    }),
    toolOrder: settings.toolOrder ?? Object.keys(settings.tools ?? {}).sort(),
    prepareStep: prepareNextStep,
  });
}
