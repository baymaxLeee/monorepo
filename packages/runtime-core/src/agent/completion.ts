import type { TaskResult } from "../harness/session-machine/tasks.js";
import { turnFileUpdates } from "../hosts/runtime/transcript.js";
import { isParentInput } from "../protocol/session-projection/selectors.js";
import type { DeliveryRow, SessionView } from "../protocol/session-projection/tables.js";
import { TASK_INTERRUPT_TOOL_NAME } from "../protocol/task-tools.js";

function isInterrupt({ source }: DeliveryRow) {
  return source && "control" in source && source.control === TASK_INTERRUPT_TOOL_NAME;
}

/** The parent commits its latest delivery ID. A child-only stream reads the
 * corresponding input in journal order, ignoring reports from its own children. */
export function latestAssignmentInput(view: SessionView) {
  let latest: DeliveryRow | undefined;
  for (const row of Object.values(view.deliveries)) {
    if (!isParentInput(view, row) && !isInterrupt(row)) continue;
    if (
      !latest ||
      row.introducedAt > latest.introducedAt ||
      (row.introducedAt === latest.introducedAt && row.introducedIndex > latest.introducedIndex)
    )
      latest = row;
  }
  return latest;
}

export function failedToStart(delivery: Pick<DeliveryRow, "outcome" | "turnId"> | undefined) {
  return delivery?.outcome === "failed" && delivery.turnId === undefined;
}

export function assignmentCompletion(view: SessionView, delivery: DeliveryRow | undefined): TaskResult | undefined {
  if (!delivery) return undefined;
  if (isInterrupt(delivery) && delivery.outcome === "applied")
    return { outcome: "cancelled", reason: "delegation-interrupted" };
  if (failedToStart(delivery)) {
    return {
      outcome: "failed",
      error: { code: "DELEGATED_CHILD_START_FAILED", message: delivery.reason ?? "Delegated child failed to start" },
    };
  }
  const turn = delivery.turnId && view.turns[delivery.turnId];
  if (!turn || turn.status !== "settled") return undefined;
  if (turn.outcome === "completed") {
    const publications = turnFileUpdates(view, turn.turnId);
    return { outcome: "completed", ...(publications.length && { publications }) };
  }
  if (turn.outcome === "cancelled") return { outcome: "cancelled", reason: turn.error?.message ?? "child-cancelled" };
  return {
    outcome: "failed",
    error: turn.error ?? { code: "DELEGATED_CHILD_FAILED", message: "Delegated child failed" },
  };
}
