import { resolveInteractionResponse } from "../../harness/hitl/delivery.js";
import {
  admitAndSettleResponse,
  type InteractionResponseCommand,
  type InteractionResponseIdentity,
} from "../../harness/hitl/responses.js";
import { historyPrefixDigest, sessionModelHistory } from "../../harness/messages.js";
import { commitTransitions, fact, transition, type Transition } from "../../harness/session-machine/commit.js";
import { checkedCommit } from "../../harness/session-machine/lines.js";
import { SessionProjectionContext } from "../../hosts/fenced/session-lines.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type RuntimeSessionCommit,
  type ProgramCursor,
  type RuntimeSessionJournal,
  type RuntimeSessionRead,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
  type RuntimeTurnAttemptOwnership,
  type RuntimeContextCheckpointRecord,
  type RuntimeHostOperationStore,
} from "../../hosts/fenced/storage.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { DeliveryAdmittedData } from "../../protocol/session-events/families/delivery.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { projectActiveTurn } from "./turn-state.js";

export interface RuntimeSessionTransitionInput {
  readonly programCursor?: ProgramCursor;
  /** Stable command identity. Retrying the same command must reuse this id. */
  readonly commitId: string;
  /** Stable event time for this logical command. */
  readonly at: string;
}

interface ParentMailbox {
  readonly sessionId: string;
  admit(view: Readonly<SessionView>): Transition;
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
  async observeJournal(
    fromPosition: number,
    signal: AbortSignal,
    onCommit: (line: RuntimeSessionCommit["line"]) => void,
  ) {
    if (!this.journal.subscribe) throw new Error("Runtime Session journal does not support a durable commit stream");
    for await (const line of this.journal.subscribe(this.sessionId, fromPosition, signal)) {
      if ("facts" in line && !signal.aborted) onCommit(line);
    }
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

  load(beforePosition?: number): Promise<RuntimeSessionRead<SessionView>> {
    return this.journal.load(this.sessionId, beforePosition);
  }

  async getTurnState() {
    return projectActiveTurn((await this.load()).view);
  }

  streamJournal(fromPosition: number, signal?: AbortSignal) {
    if (!this.journal.subscribe) throw new Error("Runtime Session journal does not support a durable commit stream");
    return this.journal.subscribe(this.sessionId, fromPosition, signal);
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
    return this.serialized(async () => {
      const result = await this.commit({ at, commitId: identity.responseId + ":settled" }, (view) =>
        responseTransition(view, command, identity, delivery),
      );
      const projection = "projection" in result ? result.projection : await this.load();
      const response = projection.view.responses[identity.responseId];
      if (!response) throw new Error("Interaction response did not project its response");
      const cause = projection.view.interactions[command.interactionId]?.cause;
      const wake =
        result.type === "committed" &&
        cause !== undefined &&
        "responseId" in cause &&
        cause.responseId === response.responseId;
      return { type: result.type, projection, response, wake };
    });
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
        return await this.journal.append(this.sessionId, projection.position, commit);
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
) {
  if (!view.interactions[command.interactionId])
    throw new RuntimeInteractionResponseStaleError(command.interactionId, command.subjectRevision);
  const response = admitAndSettleResponse(view, {
    ...command,
    ...identity,
    delivery: { ...delivery, deliveryId: identity.deliveryId },
  });
  if ("replayOf" in response) return response;
  if (!response.events.some((event) => event.type === "interaction.settled")) {
    if (response.events.some((event) => event.type === "response.settled" && event.data.outcome === "stale"))
      throw new RuntimeInteractionResponseStaleError(command.interactionId, command.subjectRevision);
    return response;
  }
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

  loadProgramCursor(callId: string) {
    if (!this.store.loadProgramCursor) throw new Error("Missing program checkpoint store");
    return this.store.loadProgramCursor(this.sessionId, callId);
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
        this.store.appendWithTurnAttempt(this.sessionId, position, commit, { ...attempt, historyRevision: position }),
      ),
    );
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
    mailbox?: ParentMailbox,
  ) {
    return this.serialized(() =>
      this.writeWithAttempt(input, decide, async (position, commit) => {
        if (!mailbox)
          return this.store.appendForTurnAttempt(
            this.sessionId,
            position,
            input.programCursor ? { ...commit, programCursor: input.programCursor } : commit,
            ownership,
          );
        if (mailbox.sessionId === this.sessionId) throw new Error("Cannot send upstream mail to self");
        const target = await this.store.load(mailbox.sessionId);
        const delivery = checkedCommit(target.view, mailbox.admit(target.view), input);
        return this.store.appendForTurnAttempt(this.sessionId, position, commit, ownership, {
          sessionId: mailbox.sessionId,
          expectedPosition: target.position,
          commit: delivery,
        });
      }),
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
    append: (position: number, commit: RuntimeSessionCommit) => Promise<AppendCommitResult<SessionView>>,
  ): Promise<AppendCommitResult<SessionView> | { readonly type: "replayed"; readonly replayOf: string }> {
    for (;;) {
      const projection = await this.load();
      const change = decide(projection.view);
      if ("replayOf" in change) return { type: "replayed", replayOf: change.replayOf };
      try {
        const commit = checkedCommit(projection.view, change, input);
        return await append(projection.position, commit);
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

  loadProgramCursor(callId: string) {
    return this.session.loadProgramCursor(callId);
  }

  commitContextCheckpoint(record: Omit<RuntimeContextCheckpointRecord, "turnId" | "turnAttemptEpoch">) {
    return this.session.commitContextCheckpoint(
      { at: new Date().toISOString(), commitId: `${record.changeId}:completed` },
      { ...record, turnId: this.ownership.turnId, turnAttemptEpoch: this.ownership.attemptEpoch },
    );
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  load(): Promise<RuntimeSessionRead<SessionView>> {
    return this.session.load();
  }

  transition(input: RuntimeSessionTransitionInput, decide: RuntimeSessionTransition, mailbox?: ParentMailbox) {
    return this.session.transitionForTurnAttempt(this.ownership, input, decide, mailbox);
  }
}

/**
 * Canonical semantic commit boundary. A host must never receive raw lifecycle
 * facts: terminal facts first close their open descendants and the resulting
 * line must satisfy both the event schemas and stream invariants.
 */
export class RuntimeInteractionResponseStaleError extends Error {
  readonly name = "RuntimeInteractionResponseStaleError";

  constructor(
    readonly interactionId: string,
    readonly subjectRevision: number,
  ) {
    super(`Interaction ${interactionId} is no longer open at subject revision ${subjectRevision}`);
  }
}
