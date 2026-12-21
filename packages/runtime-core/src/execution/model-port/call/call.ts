/** One SDK request per sampling step. The harness owns the next decision. */
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { UIMessageChunk } from "ai";

import type { SessionModelContext } from "../../../context/engine/context-engine.js";
import { appendWorkspaceChangeEvent, type PublishedFileReference } from "../../../context/environment.js";
import type { ModelCatalog } from "../../../tools/core/loadout.js";
import { compileAuthorizationMode, type AuthorizationMode } from "../../policy/authorization-mode.js";
import { assertContextGeneration, type ContextProjectionBinding } from "../../session/checkpoint.js";
import type { SessionModelHostPorts } from "../../session/turn-step-types.js";
import type { ModelFileChunk } from "../stream/emission.js";
import { createModelStreamRetryPolicy, type ModelRetryEvent } from "./retry.js";
import { executeSessionModelRun } from "./run.js";
type Catalog = Awaited<ReturnType<ModelCatalog["project"]>>;
export interface PreparedModel extends Pick<
  SessionModelContext,
  "model" | "limits" | "instructions" | "remoteCompaction"
> {
  readonly modelId: string;
  readonly providerId: string;
  readonly reasoningEffort: string;
  readonly settingsRevision: number;
  readonly authorizationMode: AuthorizationMode;
}

export interface ModelProvider {
  readonly currentModel: PreparedModel;
  prepareModel(revision: number, signal: AbortSignal): Promise<void>;
  loadCheckpoint: SessionModelContext["loadCheckpoint"];
  fileOptions(signal: AbortSignal): SessionModelContext["fileOptions"];
  onUsage?: SessionModelContext["onUsage"];
  onCompaction?: SessionModelContext["onCompaction"];
  onRetry(event: ModelRetryEvent): void;
  waitForRetry?(attempt: number, signal: AbortSignal): Promise<void>;
  observeWorkspace?(): Promise<readonly string[]>;
  publishFile?(
    file: ModelFileChunk,
    context: { stepNumber: number; index: number; signal: AbortSignal },
  ): Promise<ModelFileChunk>;
}

function retryPolicy(provider: ModelProvider, signal: AbortSignal) {
  return createModelStreamRetryPolicy({
    signal,
    emit: (event) => provider.onRetry(event),
    wait: provider.waitForRetry
      ? (attempt, retrySignal) => provider.waitForRetry!(attempt, retrySignal ?? signal)
      : undefined,
  });
}

interface ModelContextInput {
  readonly signal: AbortSignal;
  readonly provider: ModelProvider;
  readonly catalog: Catalog;
  readonly generation: ContextProjectionBinding;
  currentGeneration(): Promise<ContextProjectionBinding>;
}

export function prepareModelContext(input: ModelContextInput): SessionModelContext {
  const { provider, catalog, generation } = input;
  const { model, limits, instructions, remoteCompaction, authorizationMode } = provider.currentModel;
  return {
    automaticReview: compileAuthorizationMode(authorizationMode).approvalsReviewer === "auto_review",
    generation,
    loadCheckpoint: () => provider.loadCheckpoint(),
    validateGeneration: async () => assertContextGeneration(await input.currentGeneration(), generation),
    model,
    limits,
    instructions,
    tools: catalog.tools,
    compactionRetry: retryPolicy(provider, input.signal),
    remoteCompaction,
    fileOptions: provider.fileOptions(input.signal),
    onCompaction: (event) => provider.onCompaction?.(event),
    onUsage: (tokens, compacted) => provider.onUsage?.(tokens, compacted),
  };
}

export function prepareModelCall(
  input: ModelContextInput & {
    readonly memoryHint?: LanguageModelV4Prompt[number];
    readonly publishedFiles: readonly PublishedFileReference[];
    readonly sessionId: string;
    readonly turnId: string;
    readonly stepNumber: number;
    publishChunk(chunk: UIMessageChunk): void;
    readonly pendingProviderCallIds: ReadonlySet<string>;
    readonly takenCallIds: readonly string[];
    claim(modelRunId: string, phase: "start" | "reproject" | "compaction"): Promise<void>;
  },
): Awaited<ReturnType<SessionModelHostPorts["modelTransport"]>> {
  const { sessionId, turnId, stepNumber, provider, catalog } = input;
  const { modelId, settingsRevision, model, limits, instructions } = provider.currentModel;
  return {
    modelId,
    settingsRevision,
    claim: input.claim,
    context: prepareModelContext(input),
    async invoke(messages, signal, onOutput, inputTokens, trailingUserNote) {
      signal.throwIfAborted();
      const paths = await provider.observeWorkspace?.();
      signal.throwIfAborted();
      return executeSessionModelRun({
        sessionId,
        turnId,
        stepNumber,
        trailingUserNote,
        pendingProviderCallIds: input.pendingProviderCallIds,
        messages: paths?.length ? appendWorkspaceChangeEvent(messages, paths, input.pendingProviderCallIds) : messages,
        publishedFiles: input.publishedFiles,
        memoryHint: input.memoryHint,
        signal,
        publishChunk: input.publishChunk,
        onOutput,
        contextLimits: limits,
        inputTokens,
        retry: retryPolicy(provider, signal),
        rootOnlyToolNames: catalog.rootOnlyToolNames,
        takenCallIds: input.takenCallIds,
        modelRun: {
          model,
          instructions,
          tools: catalog.tools,
          activeTools: catalog.activeTools,
          toolOrder: catalog.toolOrder,
        },
        publishFile: provider.publishFile
          ? (file, index, active) => provider.publishFile!(file, { stepNumber, index, signal: active })
          : undefined,
      });
    },
  };
}
