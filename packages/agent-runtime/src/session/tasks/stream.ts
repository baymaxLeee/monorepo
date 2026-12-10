import type { RuntimeSessionProjection } from "../../execution/journal.js";
import {
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  type RuntimeInteractionPresentationBinding,
  type RuntimeUIMessage,
  type SessionUIMessageProjectionOptions,
} from "../../execution/session-ui-messages.js";
import type { TurnOutcome } from "../../protocol/session-events/families/turn.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";

export interface DelegatedTaskStreamFrame {
  readonly childSessionId: string;
  readonly cursor: number;
  readonly status: "working" | "idle" | "ended";
  readonly latestTurnOutcome?: TurnOutcome;
  readonly messages: RuntimeUIMessage[];
  readonly interactionBindings: RuntimeInteractionPresentationBinding[];
}

/** Resolve a ChildSession only through the durable parent Task relationship. */
export function delegatedTaskChildSessionId(parent: SessionView, taskId: string): string | null {
  if (!parent.tasks[taskId]) return null;
  return (
    Object.values(parent.childSessions).find((child) => "taskId" in child.owner && child.owner.taskId === taskId)
      ?.sessionId ?? null
  );
}

/** Canonical child journal projection consumed by both Cloud and Desktop transports. */
export function projectDelegatedTaskStreamFrame(
  childSessionId: string,
  child: RuntimeSessionProjection<SessionView> | null,
  options: SessionUIMessageProjectionOptions = {},
): DelegatedTaskStreamFrame {
  if (!child || child.view.session.status === "new")
    return { childSessionId, cursor: child?.position ?? 0, status: "working", messages: [], interactionBindings: [] };
  const { latestTurnId } = child.view.session;
  const latestTurn = latestTurnId ? child.view.turns[latestTurnId] : undefined;
  return {
    childSessionId,
    cursor: child.position,
    status:
      child.view.session.status === "ended"
        ? "ended"
        : !latestTurnId || Object.values(child.view.turns).some((turn) => turn.status === "running")
          ? "working"
          : "idle",
    ...(latestTurn?.outcome && { latestTurnOutcome: latestTurn.outcome }),
    messages: projectSessionUIMessages(child.view, options),
    interactionBindings: projectSessionInteractionBindings(childSessionId, child.view),
  };
}
