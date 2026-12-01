import type { LanguageModelV4, LanguageModelV4Middleware } from "@ai-sdk/provider";
import type { ModelMessage, StreamTextOnChunkCallback, ToolLoopAgentSettings, ToolSet } from "ai";

import type { ModelContextLimits } from "../context/budget.js";
import type { ContextCompactionEvent } from "../context/compaction.js";
import type { projectRuntimeContext } from "../context/history.js";
import type { RemoteCompactionAdapter } from "../context/remote-compaction.js";
import type { RuntimeTokenUsage } from "../context/usage.js";
import type { ModelStreamRetryPolicy } from "./model-retry.js";

type SdkLoopSettings<C extends Record<string, unknown>> = ToolLoopAgentSettings<never, ToolSet, C>;

/** Host-provided immutable settings for one RuntimeTurn. The input queue and
 * SDK adapter remain kernel-owned and cannot be supplied by a host. */
export type RuntimeTurnSettings<C extends Record<string, unknown>> = Omit<
  SdkLoopSettings<C>,
  "model" | "prepareStep" | "stopWhen"
> & {
  model: LanguageModelV4;
  stopWhen?: SdkLoopSettings<C>["stopWhen"];
  /** Successful batches made exclusively of these tools end at their tool
   * results, without another model sampling step. */
  terminalTools?: readonly string[];
  /** Stateless host binding for local history summaries. It preserves the
   * active turn's provider, model, and reasoning effort. */
  compactionModel?: LanguageModelV4;
  contextLimits?: ModelContextLimits;
  remoteCompaction?: RemoteCompactionAdapter;
  stepCheckpoint?: {
    assistantId: string;
    save: Awaited<ReturnType<typeof projectRuntimeContext>>["saveStepCheckpoint"];
  };
  onHistoryReplacement?: () => void;
  onCompactionUsage?: (usage: RuntimeTokenUsage) => void;
  onContextUsage?: (activeContextTokens: number) => void | Promise<void>;
  onCompaction?: (event: ContextCompactionEvent) => void;
  compactionRetry?: ModelStreamRetryPolicy;
  /** Capture once per SDK step, including after steering. Retries reuse the captured binding. */
  captureStep?: () => Promise<{
    model: LanguageModelV4;
    contextLimits: ModelContextLimits;
    compactionModel: LanguageModelV4;
    remoteCompaction?: RemoteCompactionAdapter;
    instructions?: SdkLoopSettings<C>["instructions"];
    replayInitialMessages?: ModelMessage[];
  }>;
  middleware?: LanguageModelV4Middleware[];
  /** AI SDK current-step provider stream retries. Hosts must classify safe
   * retry boundaries before surfacing an error part to the loop. */
  streamRetries?: number;
  onChunk?: StreamTextOnChunkCallback<ToolSet>;
  prepareStep?: SdkLoopSettings<C>["prepareStep"];
};
