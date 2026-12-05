import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type RuntimeSessionJournal,
  type RuntimeSessionProjection,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type RuntimeTurnAttemptOwnership,
  type RuntimeContextCheckpointRecord,
  type RuntimeHostOperationStore,
} from "../execution/journal.js";
import { historyPrefixDigest, sessionModelHistory } from "../execution/session-model-messages.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { DeliveryAdmittedData } from "../protocol/session-events/families/delivery.js";
import { subjectTurn } from "../protocol/session-projection/selectors.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { resolveInteractionResponse } from "./interaction-response.js";
import { SessionProjectionContext } from "./live-projection.js";
import { commitTransitions, fact, toRuntimeSessionCommit, transition, type Transition } from "./machine/commit.js";
import { checkedLine, SessionLineContractError } from "./machine/lines.js";
import {
  admitAndSettleResponse,
  type InteractionResponseCommand,
  type InteractionResponseIdentity,
} from "./machine/responses.js";

export interface RuntimeSessionTransitionInput {
  /** Stable command identity. Retrying the same command must reuse this id. */
  readonly commitId: string;
  /** Stable event time for this logical command. */
  readonly at: string;
}

export type RuntimeSessionTransition = (view: Readonly<SessionView>) => Transition | { readonly replayOf: string };

/**
 * The single shared writer for Session lifecycle facts.
 *
 * Hosts own physical storage, leases, and transport. They do not own a second
 * lifecycle state machine: every semantic write is decided from the latest
 * Session projection and appended through this class. Position conflicts are
 * reloaded and recomputed; commit identity conflicts fail closed in the host
 * journal.
 */
export class RuntimeSession {
  private readonly observers = new Set<{
    readonly publish: (commit: RuntimeSessionCommit, view: SessionView) => void;
    readonly onError?: (error: unknown) => void;
  }>();

  observeCommits(
    observer: (commit: RuntimeSessionCommit, view: SessionView) => void,
    onError?: (error: unknown) => void,
  ) {
    const registration = { publish: observer, onError };
    this.observers.add(registration);
    return () => this.observers.delete(registration);
  }

  async observeJournal(
    fromPosition: number,
    signal: AbortSignal,
    onCommit: (line: RuntimeSessionCommit["line"]) => void,
  ) {
    if (this.journal.subscribe) {
      for await (const line of this.journal.subscribe(this.sessionId, fromPosition, signal)) {
        if ("facts" in line && !signal.aborted) onCommit(line);
      }
      return;
    }
    // In-memory journals can publish directly through their Session writer.
    if (signal.aborted) return;
    const stop = this.observeCommits((commit) => onCommit(commit.line));
    try {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      stop();
    }
  }

  protected published(commit: RuntimeSessionCommit, result: AppendCommitResult<SessionView>) {
    if (result.type === "committed") {
      for (const observer of this.observers) {
        try {
          observer.publish(commit, result.projection.view);
        } catch (error) {
          try {
            observer.onError?.(error);
          } catch {
            // Observation is a fallible transport after the durable commit.
          }
        }
      }
    }
    return result;
  }

  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    sessionId: string,
    private readonly journal: RuntimeSessionJournal<SessionView>,
  ) {
    this.projectionContext = SessionProjectionContext.open(journal, sessionId);
  }

  private readonly projectionContext: SessionProjectionContext;

  get sessionId(): string {
    return this.projectionContext.sessionId;
  }

  load(): Promise<RuntimeSessionProjection<SessionView>> {
    return this.journal.load(this.sessionId);
  }

  transition(
    input: RuntimeSessionTransitionInput,
    decide: RuntimeSessionTransition,
  ): Promise<AppendCommitResult<SessionView> | { readonly type: "replayed"; readonly replayOf: string }> {
    return this.serialized(() => this.commit(input, decide));
  }

  /**
   * Admit and settle one structured Interaction response through the canonical
   * Session journal. The stable command id owns retry identity; hosts only add
   * the authenticated principal and transport source.
   */
  respondToInteraction(
    command: InteractionResponseCommand,
    delivery: Omit<DeliveryAdmittedData, "deliveryId">,
    at = new Date().toISOString(),
  ) {
    const identity = interactionResponseIdentity(this.sessionId, command, delivery.principal);
    return this.transition({ at, commitId: `${identity.responseId}:settled` }, (view) =>
      responseTransition(view, command, identity, delivery),
    );
  }

  protected serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async commit(
    input: RuntimeSessionTransitionInput,
    decide: RuntimeSessionTransition,
  ): Promise<AppendCommitResult<SessionView> | { readonly type: "replayed"; readonly replayOf: string }> {
    let projection = await this.journal.load(this.sessionId);
    for (;;) {
      const change = decide(projection.view);
      if ("replayOf" in change) return { type: "replayed", replayOf: change.replayOf };
      const commit = checkedCommit(projection.view, change, input);
      try {
        return this.published(commit, await this.journal.append(this.sessionId, projection.position, commit));
      } catch (error) {
        if (!(error instanceof RuntimeSessionPositionConflictError)) throw error;
        projection = await this.journal.load(this.sessionId);
      }
    }
  }
}

function responseTransition(
  view: SessionView,
  command: InteractionResponseCommand,
  identity: ReturnType<typeof interactionResponseIdentity>,
  delivery: Omit<DeliveryAdmittedData, "deliveryId">,
  attempt?: RuntimeTurnAttemptOwnership,
) {
  const response = admitAndSettleResponse(view, {
    ...command,
    ...identity,
    delivery: { ...delivery, deliveryId: identity.deliveryId },
  });
  if ("replayOf" in response) return response;
  if (!response.events.some((event) => event.type === "interaction.settled")) {
    if (attempt && response.events.some((event) => event.type === "response.settled" && event.data.outcome === "stale"))
      throw new RuntimeInteractionResponseStaleError(command.interactionId, command.subjectRevision);
    return response;
  }
  const turnId = subjectTurn(view, view.interactions[command.interactionId]!);
  if (attempt && turnId !== attempt.turnId)
    throw new Error("Interaction response Turn attempt does not own the Interaction subject");
  const resolved = resolveInteractionResponse(view, { ...command, ...identity });
  return resolved.callSettlement ? transition(commitTransitions([response, resolved.callSettlement])) : response;
}

/** Stable host-neutral identities for retries of one response command. */
export function interactionResponseIdentity(
  sessionId: string,
  command: InteractionResponseCommand,
  principal: DeliveryAdmittedData["principal"],
): InteractionResponseIdentity & { readonly idempotencyKey: string } {
  const digest = canonicalDigest({
    principal: principal ?? null,
    idempotencyKey: command.idempotencyKey,
    interactionId: command.interactionId,
    sessionId,
  });
  return {
    idempotencyKey: digest,
    responseId: `response_${digest}`,
    deliveryId: `delivery_${digest}`,
  };
}

/** RuntimeSession variant for hosts that also persist physical Turn ownership. */
export class StoredRuntimeSession extends RuntimeSession {
  constructor(
    sessionId: string,
    private readonly store: RuntimeSessionStore<SessionView>,
  ) {
    super(sessionId, store);
  }

  get operationStore(): RuntimeHostOperationStore {
    const { dispatchHostOperation, settleHostOperation, loadHostOperation } = this.store;
    if (!dispatchHostOperation || !settleHostOperation || !loadHostOperation) {
      throw new Error("Runtime Session store has no durable host-operation capability");
    }
    return {
      dispatchHostOperation: dispatchHostOperation.bind(this.store),
      settleHostOperation: settleHostOperation.bind(this.store),
      loadHostOperation: loadHostOperation.bind(this.store),
    };
  }

  startTurnAttempt(
    input: RuntimeSessionTransitionInput,
    attempt: RuntimeTurnAttemptRecord,
    decide: RuntimeSessionTransition,
  ) {
    return this.serialized(() =>
      this.writeWithAttempt(input, decide, (position, commit) =>
        this.store.appendWithTurnAttempt(this.sessionId, position, commit, attempt),
      ),
    );
  }

  /**
   * Resolve only an already-durable Interaction response retry. Hosts use this
   * before acquiring a physical Turn owner so an exact transport replay stays
   * side-effect free, while every new settlement remains attempt-fenced.
   */
  findInteractionResponseReplay(
    command: InteractionResponseCommand,
    delivery: Omit<DeliveryAdmittedData, "deliveryId">,
  ): Promise<{ readonly type: "replayed"; readonly replayOf: string } | null> {
    const identity = interactionResponseIdentity(this.sessionId, command, delivery.principal);
    return this.serialized(async () => {
      const projection = await this.load();
      const response = admitAndSettleResponse(projection.view, {
        ...command,
        ...identity,
        delivery: { ...delivery, deliveryId: identity.deliveryId },
      });
      return "replayOf" in response ? { type: "replayed", replayOf: response.replayOf } : null;
    });
  }

  /**
   * Deliver to the current physical owner, or atomically resume a parked Turn.
   */
  respondToInteractionWithTurnAttempt(
    command: InteractionResponseCommand,
    delivery: Omit<DeliveryAdmittedData, "deliveryId">,
    attempt: RuntimeTurnAttemptRecord | RuntimeTurnAttemptOwnership,
    at = "startedAt" in attempt ? attempt.startedAt : new Date().toISOString(),
  ) {
    if ("operation" in attempt && attempt.operation !== "interaction-response") {
      throw new Error("Interaction response must admit an interaction-response Turn attempt");
    }
    const identity = interactionResponseIdentity(this.sessionId, command, delivery.principal);
    return this.serialized(async () => {
      const result = await this.writeWithAttempt(
        { at, commitId: `${identity.responseId}:settled` },
        (view) => responseTransition(view, command, identity, delivery, attempt),
        (position, commit) => {
          if (!commit.line.facts.some((event) => event.type === "interaction.settled"))
            return this.store.append(this.sessionId, position, commit);
          if (!("operation" in attempt))
            return this.store.appendForTurnAttempt(this.sessionId, position, commit, attempt);
          return this.store.appendWithTurnAttempt(this.sessionId, position, commit, {
            ...attempt,
            historyRevision: position,
          });
        },
      );
      const projection = "projection" in result ? result.projection : await this.load();
      const response = projection.view.responses[identity.responseId];
      if (!response) throw new Error("Interaction response commit did not project its response");
      const cause = projection.view.interactions[command.interactionId]?.cause;
      const settledInteraction =
        cause !== undefined && "responseId" in cause && cause.responseId === response.responseId;
      return { ...result, projection, response, settledInteraction };
    });
  }

  settleTurnAttempt(
    input: RuntimeSessionTransitionInput,
    settlement: RuntimeTurnAttemptSettlement,
    decide: RuntimeSessionTransition,
  ) {
    return this.serialized(() =>
      this.writeWithAttempt(input, decide, (position, commit) =>
        this.store.appendWithTurnAttemptSettlement(this.sessionId, position, commit, settlement),
      ),
    );
  }

  forTurnAttempt(turnId: string, attemptEpoch: number): RuntimeTurnAttemptSession {
    return new RuntimeTurnAttemptSession(this, { turnId, attemptEpoch });
  }

  transitionForTurnAttempt(
    ownership: RuntimeTurnAttemptOwnership,
    input: RuntimeSessionTransitionInput,
    decide: RuntimeSessionTransition,
  ) {
    return this.serialized(() =>
      this.writeWithAttempt(input, decide, (position, commit) =>
        this.store.appendForTurnAttempt(this.sessionId, position, commit, ownership),
      ),
    );
  }

  transitionAfterTurnAttemptInterruption(
    ownership: RuntimeTurnAttemptOwnership,
    input: RuntimeSessionTransitionInput,
    decide: RuntimeSessionTransition,
  ) {
    return this.serialized(() =>
      this.writeWithAttempt(input, decide, (position, commit) =>
        this.store.appendAfterTurnAttemptInterruption(this.sessionId, position, commit, ownership),
      ),
    );
  }

  commitContextCheckpoint(input: RuntimeSessionTransitionInput, checkpoint: RuntimeContextCheckpointRecord) {
    const append = this.store.appendWithContextCheckpoint;
    if (!append) throw new Error("Runtime Session store does not support atomic context checkpoints");
    return this.serialized(() =>
      this.writeWithAttempt(
        input,
        (view) => {
          const existing = view.contextChanges[checkpoint.changeId];
          if (existing?.status === "settled") return { replayOf: checkpoint.changeId };
          if (
            checkpoint.binding.sourceHistoryRevision > view.position ||
            historyPrefixDigest(sessionModelHistory(view), checkpoint.checkpoint.coveredThroughMessageId) !==
              checkpoint.binding.sourceHistoryDigest
          ) {
            throw new Error("Selected Session history changed before checkpoint installation");
          }
          return transition([
            ...(existing === undefined
              ? [
                  fact("context.started", {
                    changeId: checkpoint.changeId,
                    kind: "compaction",
                    turnId: checkpoint.turnId,
                    trigger: { inputTokens: checkpoint.triggerInputTokens },
                  }),
                ]
              : []),
            fact("context.settled", {
              changeId: checkpoint.changeId,
              kind: "compaction",
              outcome: "completed",
            }),
          ]);
        },
        (position, commit) => append.call(this.store, this.sessionId, position, commit, checkpoint),
      ),
    );
  }

  private async writeWithAttempt(
    input: RuntimeSessionTransitionInput,
    decide: RuntimeSessionTransition,
    append: (
      position: number,
      commit: ReturnType<typeof toRuntimeSessionCommit>,
    ) => Promise<AppendCommitResult<SessionView>>,
  ): Promise<AppendCommitResult<SessionView> | { readonly type: "replayed"; readonly replayOf: string }> {
    for (;;) {
      const projection = await this.load();
      const change = decide(projection.view);
      if ("replayOf" in change) return { type: "replayed", replayOf: change.replayOf };
      try {
        const commit = checkedCommit(projection.view, change, input);
        return this.published(commit, await append(projection.position, commit));
      } catch (error) {
        if (!(error instanceof RuntimeSessionPositionConflictError)) throw error;
      }
    }
  }
}

/** A mechanically fenced semantic writer for one physical Turn attempt. */
export class RuntimeTurnAttemptSession {
  constructor(
    private readonly session: StoredRuntimeSession,
    readonly ownership: RuntimeTurnAttemptOwnership,
  ) {}

  commitContextCheckpoint(record: Omit<RuntimeContextCheckpointRecord, "turnId" | "turnAttemptEpoch">) {
    return this.session.commitContextCheckpoint(
      { at: new Date().toISOString(), commitId: `${record.changeId}:completed` },
      { ...record, turnId: this.ownership.turnId, turnAttemptEpoch: this.ownership.attemptEpoch },
    );
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  load(): Promise<RuntimeSessionProjection<SessionView>> {
    return this.session.load();
  }

  transition(input: RuntimeSessionTransitionInput, decide: RuntimeSessionTransition) {
    return this.session.transitionForTurnAttempt(this.ownership, input, decide);
  }
}

/**
 * Canonical semantic commit boundary. A host must never receive raw lifecycle
 * facts: terminal facts first close their open descendants and the resulting
 * line must satisfy both the event schemas and stream invariants.
 */
function checkedCommit(
  view: SessionView,
  change: Transition,
  input: RuntimeSessionTransitionInput,
): ReturnType<typeof toRuntimeSessionCommit> {
  const { canonical } = checkedLine(view, change, input.at);
  return toRuntimeSessionCommit(canonical, input);
}

export { SessionLineContractError as RuntimeSessionContractError };

export class RuntimeInteractionResponseStaleError extends Error {
  readonly name = "RuntimeInteractionResponseStaleError";

  constructor(
    readonly interactionId: string,
    readonly subjectRevision: number,
  ) {
    super(`Interaction ${interactionId} is no longer open at subject revision ${subjectRevision}`);
  }
}
