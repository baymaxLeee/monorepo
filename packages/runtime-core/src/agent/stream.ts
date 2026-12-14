import type { RuntimeSessionProjection } from "../hosts/fenced/storage.js";
import {
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  type RuntimeInteractionPresentationBinding,
  type RuntimeUIMessage,
  type SessionUIMessageProjectionOptions,
} from "../hosts/runtime/ui-message.js";
import type { TaskOutcome } from "../protocol/session-events/families/task.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { assignmentCompletion, latestAssignmentInput } from "./completion.js";

export interface DelegatedTaskStreamFrame {
  readonly childSessionId: string;
  readonly cursor: number;
  readonly status: "working" | TaskOutcome | "ended";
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
  const { view } = child;
  const completion = assignmentCompletion(view, latestAssignmentInput(view));
  return {
    childSessionId,
    cursor: child.position,
    status: view.session.status === "ended" ? "ended" : (completion?.outcome ?? "working"),
    messages: projectSessionUIMessages(view, options),
    interactionBindings: projectSessionInteractionBindings(childSessionId, view),
  };
}
