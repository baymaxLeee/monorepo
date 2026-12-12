import type { ModelMessage } from "ai";

import type { RuntimeTurnAttemptSession } from "../../execution/session/session.js";
import {
  historyPrefixDigest,
  type SessionHistoryItem,
  sessionModelHistory,
  type SessionModelMessageProjectionOptions,
} from "../../harness/messages.js";
import { RuntimeContextChangeExecution } from "../../harness/session-machine/context-execution.js";
import type { RuntimeContextCheckpointBinding } from "../../hosts/fenced/storage.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { openContextWindow, projectRuntimeContext, type RuntimeContextCheckpoint } from "../history.js";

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

// Bind the range to a committed head and tail. A compacted prefix
// is never evidence of user authorization.
export function coveredHistoryLength(facts: readonly SessionHistoryItem[], position: number, stored: Stored | null) {
  if (
    !stored ||
    stored.sourceHistoryRevision > position ||
    stored.sourceHistoryDigest !== historyPrefixDigest(facts, stored.coveredThroughMessageId)
  )
    return 0;
  return facts.findIndex((item) => item.id === stored.coveredThroughMessageId) + 1;
}

async function captureContextRange(
  view: Readonly<SessionView>,
  context: SessionModelContext,
  turnId?: string,
  position = view.position,
) {
  const { generation } = context;
  const stored = await context.loadCheckpoint();
  const facts = sessionModelHistory(view);
  const checkpoint =
    stored &&
    coveredHistoryLength(facts, position, stored) > 0 &&
    stored.instructionDigest === generation.instructionDigest &&
    stored.workspaceDigest === generation.workspaceDigest &&
    stored.toolCatalogDigest === generation.toolCatalogDigest &&
    stored.compactorVersion === generation.compactorVersion &&
    (stored.remoteBinding ?? null) === (generation.remoteBinding ?? null)
      ? stored
      : null;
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
  const pending = new Set(
    Object.values(view.calls).flatMap((call) =>
      call.executionOwner === "provider" && call.status !== "settled" && "modelRunId" in call.owner
        ? ["model:" + call.owner.modelRunId]
        : [],
    ),
  );
  const history = facts.map((item, index) => ({
    id: item.id,
    role: item.role,
    protected:
      pending.has(item.id) || (index > latestModelIndex && item.turnId === turnId && item.id.startsWith("delivery:")),
    project: (hydrate: boolean) => item.project(hydrate ? options : estimate),
  }));

  return { stored, checkpoint, history, facts };
}

export class ContextEngine {
  private issued?: { modelRunId: string; messages: Promise<readonly ModelMessage[]> };

  async messagesForTools(
    modelRunId: string,
    load: () => Promise<{
      view: Readonly<SessionView>;
      context: SessionModelContext;
      position?: number;
      signal?: AbortSignal;
    }>,
  ) {
    if (this.issued?.modelRunId !== modelRunId) {
      const messages = load().then(async ({ view, context, position, signal }) => {
        const { history, checkpoint } = await captureContextRange(view, context, undefined, position);
        const { render, state, end } = await openContextWindow({ ...context, history, checkpoint, signal });
        signal?.throwIfAborted();
        return (await render(state, end, true)).messages;
      });
      this.issued = { modelRunId, messages };
    }
    return this.issued.messages;
  }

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
    const turnId = session.ownership.turnId;
    const { stored, checkpoint, history, facts } = await captureContextRange(view, context, turnId);
    const changeId = `${modelRunId}:compaction:${(stored?.revision ?? 0) + 1}`;
    let triggerTokens = 0;
    const change = new RuntimeContextChangeExecution(session, changeId, turnId, {
      kind: "compaction",
      triggerInputTokens: () => triggerTokens,
    });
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
      this.issued = { modelRunId, messages: Promise.resolve(projected.messages) };
      return { messages: projected.messages, inputTokens: projected.inputTokens };
    } catch (error) {
      await change.fail(error);
      throw error;
    }
  }
}
