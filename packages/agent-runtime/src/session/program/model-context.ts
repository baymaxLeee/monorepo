import type { ModelMessage } from "ai";

import { projectRuntimeContext, type RuntimeContextCheckpoint } from "../../context/history.js";
import type { RuntimeContextCheckpointBinding } from "../../execution/journal.js";
import { projectSessionUIMessages } from "../../execution/session-ui-messages.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { callTurn } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { RuntimeContextChangeExecution } from "../context-execution.js";
import type { RuntimeTurnAttemptSession } from "../journal-session.js";

type Projection = Parameters<typeof projectRuntimeContext>[0];
type Generation = Omit<RuntimeContextCheckpointBinding, "sourceHistoryDigest" | "sourceHistoryRevision">;
export interface SessionModelContext extends Pick<
  Projection,
  | "model"
  | "limits"
  | "tools"
  | "instructions"
  | "prepareRecent"
  | "compactionRetry"
  | "remoteCompaction"
  | "onCompaction"
> {
  readonly generation: Generation;
  readonly stored: (RuntimeContextCheckpoint & RuntimeContextCheckpointBinding) | null;
  onUsage?(tokens: number, compacted: boolean): void;
}

/** Eve's pre-sample boundary uses this Session's journal and its fenced checkpoint store. */
export async function prepareSessionModelContext(
  session: RuntimeTurnAttemptSession,
  view: Readonly<SessionView>,
  modelRunId: string,
  transport: {
    modelId: string;
    settingsRevision: number;
    context: SessionModelContext;
    claim(id: string): Promise<void>;
  },
  signal?: AbortSignal,
): Promise<ModelMessage[]> {
  const { turnId } = session.ownership;
  const { context } = transport;
  const { generation, stored } = context;
  const messages = projectSessionUIMessages(view);
  const historyDigest = (id: string) => {
    const index = messages.findIndex((message) => message.id === id);
    return index < 0 ? undefined : canonicalDigest(messages.slice(0, index + 1));
  };
  const checkpoint =
    stored &&
    stored.sourceHistoryRevision <= view.position &&
    stored.sourceHistoryDigest === historyDigest(stored.coveredThroughMessageId) &&
    stored.instructionDigest === generation.instructionDigest &&
    stored.workspaceDigest === generation.workspaceDigest &&
    stored.toolCatalogDigest === generation.toolCatalogDigest &&
    stored.compactorVersion === generation.compactorVersion &&
    (stored.remoteBinding ?? null) === (generation.remoteBinding ?? null)
      ? stored
      : null;
  // The checkpoint revision identifies one replacement. After a crash, the
  // same logical sample resumes the open Change until its checkpoint commits.
  const changeId = `${modelRunId}:compaction:${(stored?.revision ?? 0) + 1}`;
  let triggerTokens = 0;
  const change = new RuntimeContextChangeExecution(session, changeId, turnId, {
    kind: "compaction",
    triggerInputTokens: () => triggerTokens,
  });
  const completedToolCallIds = Object.values(view.calls)
    .filter((call) => call.status === "settled" && callTurn(view, call) === turnId)
    .map((call) => call.callId);
  const projected = await projectRuntimeContext({
    ...context,
    messages,
    signal,
    checkpoint,
    checkpointRevision: stored?.revision,
    stepCheckpoint: completedToolCallIds.length ? { assistantId: turnId, completedToolCallIds } : undefined,
    onContextUsage(tokens) {
      triggerTokens = tokens;
      context.onUsage?.(tokens, checkpoint !== null);
    },
    runCompactionModel: (invoke) =>
      change.runModel({
        modelId: transport.modelId,
        settingsRevision: transport.settingsRevision,
        claim: (id) => transport.claim(id),
        invoke,
      }),
    saveCheckpoint: async (next) => {
      const id = next.coveredThroughMessageId;
      const digest = historyDigest(id);
      if (digest === undefined) throw new Error("Context checkpoint is outside selected Session history");
      const compacted = next.state.version === "step-compaction-v2" ? next.state.compacted : next.state;
      await session.commitContextCheckpoint({
        changeId,
        coveredTurnId: view.turns[id]?.turnId ?? view.deliveries[id]?.turnId ?? null,
        triggerInputTokens: triggerTokens,
        checkpoint: next,
        binding: {
          ...generation,
          sourceHistoryRevision: view.position,
          sourceHistoryDigest: digest,
          remoteBinding: "binding" in compacted ? compacted.binding : null,
        },
      });
    },
  });
  return projected.messages;
}
