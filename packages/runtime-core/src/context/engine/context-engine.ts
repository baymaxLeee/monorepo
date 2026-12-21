import type { ModelMessage } from "ai";

import type { RuntimeTurnAttemptSession } from "../../execution/session/session.js";
import {
  historyPrefixDigest,
  coveredHistoryLength,
  sessionModelHistory,
  type SessionModelMessageProjectionOptions,
} from "../../harness/messages.js";
import { RuntimeContextChangeExecution, policyReviewId } from "../../harness/session-machine/context-execution.js";
import type { RuntimeContextCheckpointBinding } from "../../hosts/fenced/storage.js";
import { callTurn } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { estimateReviewTokens } from "../../tools/guardian/prompt.js";
import type { ApprovalReviewRequest } from "../../tools/guardian/reviewer.js";
import { collectTranscript } from "../../tools/guardian/transcript.js";
import { sourceProjection } from "../../tools/research/source-stream.js";
import { resolveContextWindow } from "../budget.js";
import { COMPACTION_STATE_VERSION } from "../compaction/compactor.js";
import { compactionCut, openContextWindow, projectRuntimeContext, type RuntimeContextCheckpoint } from "../history.js";
import { ContextCompactionIneffectiveError } from "../overflow.js";

type Projection = Parameters<typeof projectRuntimeContext>[0];
type Generation = Omit<RuntimeContextCheckpointBinding, "sourceHistoryDigest" | "sourceHistoryRevision">;
type Stored = RuntimeContextCheckpoint & RuntimeContextCheckpointBinding;
export interface SessionModelContext extends Pick<
  Projection,
  "model" | "limits" | "tools" | "instructions" | "compactionRetry" | "remoteCompaction" | "onCompaction"
> {
  readonly generation: Generation;
  readonly automaticReview?: boolean;
  loadCheckpoint(): Stored | null | Promise<Stored | null>;
  validateGeneration?(): Promise<void>;
  readonly fileOptions?: SessionModelMessageProjectionOptions;
  onUsage?(tokens: number, compacted: boolean): void;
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
  const covered = coveredHistoryLength(facts, position, stored);
  const checkpoint =
    stored &&
    covered > 0 &&
    // Local summaries use only the transcript and fixed compaction instructions.
    // Remote compaction also receives the active model instructions.
    (stored.state.version === COMPACTION_STATE_VERSION || stored.instructionDigest === generation.instructionDigest) &&
    stored.workspaceDigest === generation.workspaceDigest &&
    stored.toolCatalogDigest === generation.toolCatalogDigest &&
    stored.compactorVersion === generation.compactorVersion &&
    (stored.remoteBinding ?? null) === (generation.remoteBinding ?? null)
      ? stored
      : null;
  const options = context.fileOptions ?? {};
  const latestModelIndex = facts.map((item) => item.role).lastIndexOf("assistant");
  // Reviews can happen while runtime calls are still pending. Protect their
  // issuing step too, merging overlapping spans of delayed provider receipts.
  const positions = new Map(facts.map((item, index) => [item.id, index]));
  const receipts = new Map<string, number>();
  const pending = new Set<string>();
  const pageReads = new Map<string, Set<string>>();
  for (const call of Object.values(view.calls)) {
    if (!("modelRunId" in call.owner)) continue;
    const issuer = "model:" + call.owner.modelRunId;
    if (call.status !== "settled") pending.add(issuer);
    else if (call.outcome === "completed" && sourceProjection(call.capability.metadata)?.kind === "fetched-page") {
      const reads = pageReads.get(issuer) ?? new Set<string>();
      reads.add(call.callId);
      pageReads.set(issuer, reads);
    }
    if (!call.providerResult) continue;
    const receipt = positions.get("model:" + call.providerResult.modelRunId);
    if (receipt !== undefined) receipts.set(issuer, Math.max(receipt, receipts.get(issuer) ?? -1));
  }
  let through = -1;
  const history = facts.map((item, index) => {
    const joinsPrevious = index <= through;
    through = Math.max(through, receipts.get(item.id) ?? -1);
    // Reuse frozen results only in this captured range. A placeholder must
    // never become the final attachment in sampling or remote compaction.
    let resolved: ModelMessage[] | undefined;
    return {
      id: item.id,
      role: item.role,
      source: item.source,
      pageReads: pageReads.get(item.id),
      joinsPrevious,
      protected:
        pending.has(item.id) || (index > latestModelIndex && item.turnId === turnId && item.id.startsWith("delivery:")),
      async project(hydrate: boolean, retain = false) {
        if (resolved) return resolved;
        if (hydrate) {
          const messages = await item.project(options);
          if (retain) resolved = messages;
          return messages;
        }
        let needsFiles = false;
        const placeholder = () => {
          needsFiles = true;
          return "file:runtime-attachment";
        };
        const messages = await item.project({
          ...options,
          userFileUrl: placeholder,
          prepareFile: async (part) => [{ type: part.type, mediaType: part.mediaType, data: new URL(placeholder()) }],
        });
        if (!needsFiles) resolved = messages;
        return messages;
      },
    };
  });

  return { stored, checkpoint, history, facts, start: checkpoint ? covered : 0 };
}

interface ContextTransport {
  modelId: string;
  settingsRevision: number;
  context: SessionModelContext;
  claim(id: string, phase: "compaction"): Promise<void>;
}

type CapturedRange = Awaited<ReturnType<typeof captureContextRange>>;

function sameHistory(view: Readonly<SessionView>, facts: CapturedRange["facts"]) {
  const current = sessionModelHistory(view);
  return (
    current.length === facts.length &&
    current.every((item, i) => item.id === facts[i]?.id && item.digest === facts[i]?.digest)
  );
}

async function projectRange(
  session: RuntimeTurnAttemptSession,
  view: Readonly<SessionView>,
  modelRunId: string,
  transport: ContextTransport,
  range: CapturedRange,
  signal: AbortSignal | undefined,
  forceCompaction: boolean,
  reviewTrigger?: number,
) {
  const { context } = transport;
  const { generation } = context;
  const turnId = session.ownership.turnId;
  const { stored, checkpoint, history, facts } = range;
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
    return await projectRuntimeContext({
      ...context,
      history,
      signal,
      checkpoint,
      checkpointRevision: stored?.revision,
      forceCompaction,
      previousUsage:
        prior && run?.usage && run.modelId === transport.modelId && run.settingsRevision === transport.settingsRevision
          ? { throughMessageId: prior.id, activeContextTokens: run.usage.inputTokens }
          : undefined,
      reviewTokens:
        reviewTrigger !== undefined
          ? async () => reviewTrigger
          : context.automaticReview
            ? async (steps, start) =>
                estimateReviewTokens(
                  await collectTranscript(
                    facts,
                    start,
                    turnId,
                    async (index) => (index < start ? history[index]!.project(false) : steps[index - start]!),
                    signal,
                  ),
                )
            : undefined,
      onContextUsage(tokens, trigger) {
        triggerTokens = trigger;
        if (reviewTrigger === undefined) context.onUsage?.(tokens, checkpoint !== null);
      },
      runCompactionModel: (invoke) =>
        change.runModel({
          modelId: transport.modelId,
          settingsRevision: transport.settingsRevision,
          claim: (id) => transport.claim(id, "compaction"),
          invoke,
        }),
      saveCheckpoint: async (next) => {
        const digest = historyPrefixDigest(facts, next.coveredThroughMessageId);
        if (!digest) throw new Error("Context checkpoint is outside selected Session history");
        await context.validateGeneration?.();
        if (reviewTrigger !== undefined && !sameHistory((await session.load()).view, facts))
          throw new Error("Session evidence changed during approval compaction");
        signal?.throwIfAborted();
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
  } catch (error) {
    await change.fail(error);
    throw error;
  }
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
    transport: ContextTransport,
    signal?: AbortSignal,
    forceCompaction = false,
  ): Promise<{ messages: ModelMessage[]; inputTokens: number }> {
    const range = await captureContextRange(view, transport.context, session.ownership.turnId);
    const projected = await projectRange(session, view, modelRunId, transport, range, signal, forceCompaction);
    if (projected.checkpointAdvanced) {
      const latest = (await session.load()).view;
      if (!sameHistory(latest, range.facts)) return this.prepare(session, latest, modelRunId, transport, signal);
    }
    this.issued = { modelRunId, messages: Promise.resolve(projected.messages) };
    return { messages: projected.messages, inputTokens: projected.inputTokens };
  }

  /** Review the live journal without replacing the issuing model's tool input. */
  async prepareReview(
    session: RuntimeTurnAttemptSession,
    view: Readonly<SessionView>,
    request: ApprovalReviewRequest,
    transport: ContextTransport,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { turnId } = session.ownership;
    const call = view.calls[request.toolCallId];
    if (!call || call.status === "settled" || callTurn(view, call) !== turnId)
      throw new Error("Approval request no longer belongs to a pending call in this Turn");
    const { context } = transport;
    const range = await captureContextRange(view, context, turnId);
    const { facts, history, start } = range;
    const transcript = (cut: number) =>
      collectTranscript(facts, cut, turnId, (index) => history[index]!.project(true, true), signal);
    const entries = await transcript(start);
    const trigger = await estimateReviewTokens(entries, request);
    const { inputCapacity } = resolveContextWindow(context.limits);
    if (trigger <= inputCapacity) return entries;

    // Only a completed prefix can pass sampling validation. Never feed the
    // pending call (or a provider span crossing it) to the compactor.
    let cut = compactionCut(history, start);
    while (cut > start && history[cut - 1]!.role === "user") cut--;
    if (cut <= start) throw new ContextCompactionIneffectiveError("No completed history before approval");
    const retained = await transcript(cut);
    if ((await estimateReviewTokens(retained, request)) > inputCapacity)
      throw new ContextCompactionIneffectiveError("Approval evidence exceeds the safe input window");
    signal.throwIfAborted();
    const result = await projectRange(
      session,
      view,
      policyReviewId(turnId, request),
      transport,
      { ...range, history: history.slice(0, cut) },
      signal,
      false,
      trigger,
    );
    if (!result.checkpointAdvanced) throw new ContextCompactionIneffectiveError("Approval checkpoint did not advance");
    if (!sameHistory((await session.load()).view, facts))
      throw new Error("Session evidence changed after approval compaction");
    return retained;
  }
}
