import type { AssistantModelMessage, LanguageModelUsage, ModelMessage, streamText, ToolSet } from "ai";
import { z } from "zod";

import type { ModelStreamRetryPolicy } from "../../execution/model-port/call/retry.js";
import { assertValidModelHistory } from "../../harness/session-machine/history.js";
import { estimateModelContextTokens } from "../active-context.js";
import { ContextCompactionIneffectiveError } from "../overflow.js";
import type { RunCompactionModel } from "./compactor.js";

export const remoteCheckpointSchema = z.strictObject({
  version: z.literal("responses-compaction-v2"),
  binding: z.string().min(1),
  itemId: z.string().min(1),
  encryptedContent: z.string().min(1),
});
export type RemoteCheckpoint = z.infer<typeof remoteCheckpointSchema>;

export interface RemoteCompactionInput {
  messages: ModelMessage[];
  instructions?: Parameters<typeof streamText>[0]["instructions"];
  tools?: ToolSet;
  signal?: AbortSignal;
  retry?: ModelStreamRetryPolicy;
}

/** Optional provider-owned compaction port. The kernel persists only its opaque,
 * binding-fenced checkpoint and never constructs provider options itself. */
export interface RemoteCompactionAdapter {
  binding: string;
  compact(input: RemoteCompactionInput): Promise<{ state: RemoteCheckpoint; usage: LanguageModelUsage }>;
  message(checkpoint: RemoteCheckpoint): AssistantModelMessage;
}

/** One durable ModelRun per request. Intermediate replacements never advance the journal cut. */
export async function compactRemoteTranscript(
  input: Omit<RemoteCompactionInput, "messages"> & {
    adapter: RemoteCompactionAdapter;
    groups: AsyncIterable<ModelMessage[]>;
    previous?: ModelMessage;
    capacity: number;
    runModel: RunCompactionModel;
  },
) {
  const { adapter, capacity, signal, groups, previous, runModel, ...options } = input;
  let batch: ModelMessage[] = previous ? [previous] : [];
  let remaining = capacity - estimateModelContextTokens(batch);
  let hasNewInput = false;
  async function compact(messages: ModelMessage[]) {
    signal?.throwIfAborted();
    assertValidModelHistory(messages, "sampling");
    const result = await runModel(() => adapter.compact({ ...options, signal, messages }));
    signal?.throwIfAborted();
    if (result.state.binding !== adapter.binding) throw new Error("Remote compaction binding changed");
    return result.state;
  }

  for await (const exchange of groups) {
    const cost = estimateModelContextTokens(exchange);
    // Flushing the prefix cannot make an oversized exchange fit.
    if (cost > remaining && hasNewInput && cost <= capacity) {
      batch = [adapter.message(await compact(batch))];
      remaining = capacity - estimateModelContextTokens(batch);
    }
    if (cost > remaining) {
      throw new ContextCompactionIneffectiveError(
        "Remote compaction cannot fit a complete exchange with its checkpoint",
      );
    }
    batch.push(...exchange);
    remaining -= cost;
    hasNewInput = true;
  }
  // Forced recompaction can consist of just the previous replacement.
  if (!batch.length || remaining < 0)
    throw new ContextCompactionIneffectiveError("No eligible remote compaction input");
  return compact(batch);
}
