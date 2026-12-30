import type { ReadExecPolicyRules } from "../../agent/exec-policy-rules.js";
import { modelProviderFailure } from "../../execution/model-port/call/retry.js";
import type { SessionCommitPublisher, DeliverSessionLine } from "../../execution/session-events/session-publisher.js";
import { ActiveTurn, type SessionRuntimeHost } from "../../execution/session/active-turn.js";
import { settleOwnedTurn } from "../../execution/session/finalization.js";
import type { StoredRuntimeSession } from "../../execution/session/session.js";
import { TurnAbortError, turnAbortKind } from "../../execution/session/turn-control.js";
import { SessionExecution } from "../../execution/session/turn.js";
import type { TurnProgramOutcome } from "../../harness/agent-loop.js";
import { errorInfo } from "../../harness/facts.js";
import { prepareBoundary } from "../../harness/inbox.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { TurnServices } from "../../unified-exec/turn-services.js";
import type { SessionUIStream } from "../runtime/ui-message-stream.js";
import type { RuntimeTurnAttemptOwnership } from "./storage.js";

export interface CreateSessionRuntimeInput {
  readonly session: StoredRuntimeSession;
  readonly owner: RuntimeTurnAttemptOwnership;
  readonly readExecPolicyRules?: ReadExecPolicyRules;
  readonly stream: SessionUIStream;
  readonly onCommit?: DeliverSessionLine;
  open(input: {
    readonly initial: SessionView;
    readonly signal: AbortSignal;
    readonly processes: TurnServices["processes"];
    readonly resources: AsyncDisposableStack;
  }): Promise<SessionRuntimeHost>;
  interrupt?(error: unknown): void | Promise<void>;
  release?(): void | Promise<void>;
  reportError?(error: unknown): void;
}

type SessionRunResult = (TurnProgramOutcome | { readonly status: "interrupted" }) & { readonly view: SessionView };
export interface SessionRuntimeHandle {
  run(signal: AbortSignal): Promise<SessionRunResult>;
}

/**
 * The Session store commits lines and the attempt fence in the same transaction.
 * No serialized actor copy or pending-lines outbox is needed here.
 */
async function driveClaimed(input: CreateSessionRuntimeInput, signal: AbortSignal): Promise<SessionRunResult> {
  const { session, owner } = input;
  const lifetime = new AsyncDisposableStack();
  const fence = new AbortController();
  const abort = () => {
    // A Stop must still publish its final cancellation line.
    if (turnAbortKind(signal) === "ownership-lost") fence.abort(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  lifetime.defer(() => signal.removeEventListener("abort", abort));
  const resources = new AsyncDisposableStack();
  const services = new TurnServices();
  const close = async (stack: AsyncDisposableStack) => {
    try {
      await stack.disposeAsync();
    } catch (error) {
      input.reportError?.(error);
    }
  };
  let publisher: SessionCommitPublisher | undefined;
  let outcome: TurnProgramOutcome | { status: "interrupted" };
  try {
    try {
      if (turnAbortKind(signal) === "ownership-lost") throw signal.reason;
      const initial = await session.load();
      if (!initial.view.turns[owner.turnId]) throw new Error("The physical owner has no logical Turn");
      const updateSteering = (view: SessionView) =>
        services.commands.setSteeringPending(prepareBoundary(view, owner.turnId).steering.length > 0);
      updateSteering(initial.view);
      publisher = lifetime.use(
        input.stream.follow(session, initial, owner.turnId, fence.signal, (line, view) => {
          if (line.facts.some((fact) => fact.type.startsWith("delivery."))) updateSteering(view);
          return input.onCommit?.(line, view);
        }),
      );
      await publisher.publishedThrough(initial.position);
      signal.throwIfAborted();
      const host = resources.use(
        await input.open({ initial: initial.view, signal, processes: services.processes, resources }),
      );
      signal.throwIfAborted();
      const active = new ActiveTurn(
        session,
        owner,
        host,
        signal,
        services,
        publisher,
        input.stream.write,
        input.readExecPolicyRules,
      );
      await active.open();
      const execution = new SessionExecution(session, owner, active);
      outcome = await execution.runTurnSteps(signal);
    } catch (error) {
      // If a command lost its exit acknowledgement, disposing the host
      // freezes or releases the whole scope before the failure line.
      try {
        await services.stopProcesses();
      } catch (shutdownError) {
        if (shutdownError !== error) input.reportError?.(shutdownError);
      }
      await close(resources);
      const abortKind = turnAbortKind(signal) ?? (error instanceof TurnAbortError ? error.kind : undefined);
      if (abortKind === "ownership-lost") throw signal.reason ?? error;
      if (abortKind === "host-shutdown") {
        if (!input.interrupt) throw error;
        await input.interrupt(error);
        outcome = { status: "interrupted" };
      } else {
        const settlement =
          abortKind === "user-cancelled"
            ? { status: "cancelled" as const, reason: "user-cancelled" }
            : { status: "failed" as const, error: errorInfo(modelProviderFailure(error) ?? error, "TURN_FAILED") };
        await settleOwnedTurn(session, owner, settlement);
        outcome = settlement;
      }
    }
    if (!publisher) return { ...outcome, view: (await session.load()).view };
    if (outcome.status !== "waiting" && outcome.status !== "interrupted") {
      const turn = (await session.load()).view.turns[owner.turnId];
      if (turn?.closedAt === undefined) throw new Error("Terminal Turn is missing its committed settlement");
      await publisher.publishedThrough(turn.closedAt + 1);
    }
    input.stream.finish(outcome.status);
    return { ...outcome, view: input.stream.cursor!.view };
  } finally {
    try {
      await services.close();
    } finally {
      await close(resources);
      await close(lifetime);
      await input.release?.();
    }
  }
}

/** The only public entry to a claimed Turn. Reattachment observes this owner;
 * it cannot run its program a second time. */
export function createSessionRuntime(input: CreateSessionRuntimeInput): SessionRuntimeHandle {
  let started = false;
  return {
    async run(signal) {
      if (started) throw new Error("Session owner already started");
      started = true;
      return driveClaimed(input, signal);
    },
  };
}
