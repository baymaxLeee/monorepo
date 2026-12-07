import type { ModelMessage } from "ai";

import type { RuntimeContextCheckpointBinding } from "../../execution/journal.js";
import {
  historyPrefixDigest,
  sessionModelHistory,
  type SessionModelMessageProjectionOptions,
} from "../../execution/session-model-messages.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { RuntimeContextChangeExecution } from "../../session/context-execution.js";
import type { RuntimeTurnAttemptSession } from "../../session/journal-session.js";
import { projectRuntimeContext, type RuntimeContextCheckpoint } from "../history.js";

type Projection = Parameters<typeof projectRuntimeContext>[0];
type Generation = Omit<RuntimeContextCheckpointBinding, "sourceHistoryDigest" | "sourceHistoryRevision">;
type Stored = RuntimeContextCheckpoint & RuntimeContextCheckpointBinding;
export interface SessionModelContext extends Pick<
  Projection,
  "model" | "limits" | "tools" | "instructions" | "compactionRetry" | "remoteCompaction" | "onCompaction"
> {
  readonly generation: Generation;
  loadCheckpoint(): Stored | null | Promise<Stored | null>;
  validateGeneration?(): Promise<void>;
  readonly fileOptions?: SessionModelMessageProjectionOptions;
  onUsage?(tokens: number, compacted: boolean): void;
}

export class ContextEngine {
  async prepare(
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
    forceCompaction = false,
  ): Promise<{ messages: ModelMessage[]; inputTokens: number }> {
    const { context } = transport;
    const { generation } = context;
    const stored = await context.loadCheckpoint();
    const facts = sessionModelHistory(view);
    const checkpoint =
      stored &&
      stored.sourceHistoryRevision <= view.position &&
      stored.sourceHistoryDigest === historyPrefixDigest(facts, stored.coveredThroughMessageId) &&
      stored.instructionDigest === generation.instructionDigest &&
      stored.workspaceDigest === generation.workspaceDigest &&
      stored.toolCatalogDigest === generation.toolCatalogDigest &&
      stored.compactorVersion === generation.compactorVersion &&
      (stored.remoteBinding ?? null) === (generation.remoteBinding ?? null)
        ? stored
        : null;
    const changeId = `${modelRunId}:compaction:${(stored?.revision ?? 0) + 1}`;
    const turnId = session.ownership.turnId;
    let triggerTokens = 0;
    const change = new RuntimeContextChangeExecution(session, changeId, turnId, {
      kind: "compaction",
      triggerInputTokens: () => triggerTokens,
    });
    const estimateFile: NonNullable<SessionModelMessageProjectionOptions["prepareFile"]> = async (part) => [
      { type: part.type, mediaType: part.mediaType, data: new URL("file:runtime-attachment") },
    ];
    const options = context.fileOptions ?? {};
    const estimate: SessionModelMessageProjectionOptions = {
      ...options,
      prepareFile: estimateFile,
      resolveFile: ({ mediaType, filename }) => ({ mediaType, filename, data: new URL("file:runtime-attachment") }),
    };
    const latestModelIndex = facts.map((item) => item.role).lastIndexOf("assistant");
    const history = facts.map((item, index) => ({
      id: item.id,
      role: item.role,
      protected: index > latestModelIndex && item.turnId === turnId && item.id.startsWith("delivery:"),
      project: (hydrate: boolean) => item.project(hydrate ? options : estimate),
    }));
    // A provider input count ends before that run's assistant response and tool results.
    const measured = [...history]
      .reverse()
      .find(({ id }) => id.startsWith("model:") && view.modelRuns[id.slice(6)]?.usage?.inputTokens);
    const run = measured && view.modelRuns[measured.id.slice(6)];
    const prior = measured && history[history.indexOf(measured) - 1];
    try {
      const projected = await projectRuntimeContext({
        ...context,
        history,
        signal,
        checkpoint,
        checkpointRevision: stored?.revision,
        forceCompaction,
        previousUsage:
          prior &&
          run?.usage &&
          run.modelId === transport.modelId &&
          run.settingsRevision === transport.settingsRevision
            ? { throughMessageId: prior.id, activeContextTokens: run.usage.inputTokens }
            : undefined,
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
          const digest = historyPrefixDigest(facts, next.coveredThroughMessageId);
          if (!digest) throw new Error("Context checkpoint is outside selected Session history");
          await context.validateGeneration?.();
          await session.commitContextCheckpoint({
            changeId,
            coveredTurnId: facts.find((item) => item.id === next.coveredThroughMessageId)!.turnId,
            triggerInputTokens: triggerTokens,
            checkpoint: next,
            binding: {
              ...generation,
              sourceHistoryRevision: view.position,
              sourceHistoryDigest: digest,
              remoteBinding: "binding" in next.state ? next.state.binding : null,
            },
          });
        },
      });
      if (projected.checkpointAdvanced) {
        const latest = (await session.load()).view;
        const current = sessionModelHistory(latest);
        if (
          current.length !== facts.length ||
          current.some((item, i) => item.id !== facts[i]?.id || item.digest !== facts[i]?.digest)
        )
          return this.prepare(session, latest, modelRunId, transport, signal);
      }
      return { messages: projected.messages, inputTokens: projected.inputTokens };
    } catch (error) {
      await change.fail(error);
      throw error;
    }
  }
}
