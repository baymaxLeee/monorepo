import {
  commitTransitions,
  fact,
  toRuntimeSessionCommit,
  transition,
  type Transition,
} from "../harness/session-machine/commit.js";
import { checkedLine, SessionLineContractError } from "../harness/session-machine/lines.js";
import {
  admitAndSettleResponse,
  interactionResponseDecision,
  type InteractionResponseCommand,
  type InteractionResponseIdentity,
} from "../harness/session-machine/responses.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { DeliveryAdmittedData } from "../protocol/session-events/families/delivery.js";
import { callTurn } from "../protocol/session-projection/selectors.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { resolveInteractionResponse } from "./interaction-response.js";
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
} from "./journal.js";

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
  private readonly observers = new Set<(commit: RuntimeSessionCommit, view: SessionView) => void>();

  observeCommits(observer: (commit: RuntimeSessionCommit, view: SessionView) => void) {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  protected published(commit: RuntimeSessionCommit, result: AppendCommitResult<SessionView>) {
    if (result.type === "committed") {
      for (const observer of this.observers) observer(commit, result.projection.view);
    }
    return result;
  }

  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly sessionId: string,
    private readonly journal: RuntimeSessionJournal<SessionView>,
  ) {}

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
    const identity = interactionResponseIdentity(this.sessionId, command);
    return this.transition({ at, commitId: `${identity.responseId}:settled` }, (view) => {
      const response = admitAndSettleResponse(view, {
        ...command,
        ...identity,
        decision: interactionResponseDecision(view, command),
        delivery: { ...delivery, deliveryId: identity.deliveryId },
      });
      if ("replayOf" in response) return response;
      if (response.events.some((event) => event.type === "response.settled" && event.data.outcome === "stale"))
        return response;
      const resolved = resolveInteractionResponse(view, { ...command, ...identity });
      return transition(
        commitTransitions(resolved.callSettlement === undefined ? [response] : [response, resolved.callSettlement]),
      );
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
        return this.published(commit, await this.journal.append(this.sessionId, projection.position, commit));
      } catch (error) {
        if (!(error instanceof RuntimeSessionPositionConflictError)) throw error;
        projection = await this.journal.load(this.sessionId);
      }
    }
  }
}

/** Stable host-neutral identities for retries of one response command. */
export function interactionResponseIdentity(
  sessionId: string,
  command: InteractionResponseCommand,
): InteractionResponseIdentity {
  const digest = canonicalDigest({
    idempotencyKey: command.idempotencyKey,
    interactionId: command.interactionId,
    sessionId,
  });
  return {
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
   * Settle one Interaction and admit the replacement physical owner in the
   * same host transaction. Waiting never creates another logical Turn.
   */
  respondToInteractionWithTurnAttempt(
    command: InteractionResponseCommand,
    delivery: Omit<DeliveryAdmittedData, "deliveryId">,
    attempt: RuntimeTurnAttemptRecord,
    at = attempt.startedAt,
  ) {
    if (attempt.operation !== "interaction-response") {
      throw new Error("Interaction response must admit an interaction-response Turn attempt");
    }
    const identity = interactionResponseIdentity(this.sessionId, command);
    return this.startTurnAttempt({ at, commitId: `${identity.responseId}:settled` }, attempt, (view) => {
      const response = admitAndSettleResponse(view, {
        ...command,
        ...identity,
        decision: interactionResponseDecision(view, command),
        delivery: { ...delivery, deliveryId: identity.deliveryId },
      });
      if ("replayOf" in response) return response;
      const interaction = view.interactions[command.interactionId];
      if (
        interaction === undefined ||
        interaction.status !== "open" ||
        interaction.subjectRevision !== command.subjectRevision
      ) {
        throw new RuntimeInteractionResponseStaleError(command.interactionId, command.subjectRevision);
      }
      const turnId =
        "turnId" in interaction.subject
          ? interaction.subject.turnId
          : "callId" in interaction.subject
            ? (() => {
                const call = view.calls[interaction.subject.callId];
                return call === undefined ? undefined : callTurn(view, call);
              })()
            : undefined;
      if (turnId !== attempt.turnId) {
        throw new Error("Interaction response Turn attempt does not own the Interaction subject");
      }
      const resolved = resolveInteractionResponse(view, { ...command, ...identity });
      return transition(
        commitTransitions(resolved.callSettlement === undefined ? [response] : [response, resolved.callSettlement]),
      );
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
          return transition([
            ...(existing === undefined
              ? [
                  fact("context.started", {
                    changeId: checkpoint.changeId,
                    kind: "compaction",
                    ...(checkpoint.coveredTurnId ? { turnId: checkpoint.coveredTurnId } : {}),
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
