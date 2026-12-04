import type { ImportedMessage } from "../../protocol/session-events/families/delivery.js";
import { activeTurn, turnRequester, taskAssignmentTurn } from "../../protocol/session-projection/selectors.js";
import { TASK_INTERRUPT_TOOL_NAME } from "../../protocol/task-tools.js";
import { SessionCommands } from "../commands.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { fact, transition } from "../machine/commit.js";
import { finalizeSessionTree, type SessionCleanupHost } from "../program/finalization.js";
import { stableId } from "./controls.js";
export interface DelegatedChildDelivery {
  callId: string;
  childDeliveryId: string;
  message?: string;
}

export interface DelegatedTaskWork {
  parentSessionId: string;
  parentTurnId: string;
  taskId: string;
  childSessionId: string;
  forkPosition: number | null;
  deliveries: DelegatedChildDelivery[];
}

export async function loadDelegatedTaskWork(
  parentSessionId: string,
  taskId: string,
  session: StoredRuntimeSession,
): Promise<DelegatedTaskWork | null> {
  const view = (await session.load()).view;
  const task = view.tasks[taskId];
  if (!task || task.status !== "running") return null;
  const child = Object.values(view.childSessions).find(
    (candidate) => "taskId" in candidate.owner && candidate.owner.taskId === taskId,
  );
  if (!child) throw new Error(`delegated task ${taskId} has no ChildSession`);
  const parentTurnId = taskAssignmentTurn(view, task);
  if (!parentTurnId) throw new Error(`delegated task ${taskId} has no owning Turn`);
  const spawn = view.calls[task.startedBy.callId]?.input as { fork_turns?: string } | undefined;
  return {
    parentSessionId,
    parentTurnId,
    taskId,
    childSessionId: child.sessionId,
    forkPosition: spawn?.fork_turns === "all" ? child.introducedAt : null,
    deliveries: (child.deliveries ?? []).map((delivery) => {
      const call = view.calls[delivery.callId];
      if (call?.capability.name === TASK_INTERRUPT_TOOL_NAME)
        return { callId: delivery.callId, childDeliveryId: delivery.deliveryId };
      const input = call?.input as { message?: unknown } | undefined;
      if (typeof input?.message !== "string" || input.message.length === 0) {
        throw new Error(`delegation Call ${delivery.callId} has no persisted message`);
      }
      return { callId: delivery.callId, childDeliveryId: delivery.deliveryId, message: input.message };
    }),
  };
}

export async function settleDelegatedTask(
  work: DelegatedTaskWork,
  result:
    | { outcome: "completed"; output: unknown }
    | { outcome: "failed"; error: { code: string; message: string; name?: string } }
    | { outcome: "cancelled"; reason: string },
  session: StoredRuntimeSession,
): Promise<boolean> {
  const assignmentDeliveryId = work.deliveries.at(-1)?.childDeliveryId;
  if (!assignmentDeliveryId) throw new Error(`delegated task ${work.taskId} has no assignment Delivery`);
  const resultDeliveryId = stableId("task-result", work.parentSessionId, work.taskId, assignmentDeliveryId);
  const committed = await session.transition(
    { at: new Date().toISOString(), commitId: `${work.taskId}:result:${assignmentDeliveryId}` },
    (view) => {
      const task = view.tasks[work.taskId];
      if (!task || task.status !== "running") return { replayOf: resultDeliveryId };
      const child = Object.values(view.childSessions).find(
        (candidate) => "taskId" in candidate.owner && candidate.owner.taskId === task.taskId,
      );
      if (child?.deliveries?.at(-1)?.deliveryId !== assignmentDeliveryId) return { replayOf: assignmentDeliveryId };
      return SessionCommands.completeTaskAssignment(view, {
        taskId: work.taskId,
        deliveryId: resultDeliveryId,
        result,
      });
    },
  );
  return committed.type === "committed";
}

export interface TaskSchedulerHost extends SessionCleanupHost {
  openChild(work: DelegatedTaskWork): Promise<StoredRuntimeSession>;
  readForkHistory(sessionId: string, beforePosition: number): Promise<readonly ImportedMessage[]>;
  wake(sessionId: string): Promise<void>;
}

export async function reconcileTask(parent: StoredRuntimeSession, taskId: string, host: TaskSchedulerHost) {
  const work = await loadDelegatedTaskWork(parent.sessionId, taskId, parent);
  if (!work) {
    const { view } = await parent.load();
    if (view.tasks[taskId]?.status !== "ended") return;
    const ref = Object.values(view.childSessions).find((row) => "taskId" in row.owner && row.owner.taskId === taskId);
    const child = ref && (await host.findChild(ref.sessionId));
    if (child) await finalizeSessionTree(child, host, "parent-task-ended");
    return;
  }
  const child = await host.openChild(work);
  const { view: parentView } = await parent.load();
  if (parentView.tasks[taskId]?.status === "ended") return finalizeSessionTree(child, host, "parent-task-ended");
  if (parentView.tasks[taskId]?.status !== "running") return;
  const preceding = new Set<string>();
  for (const delivery of work.deliveries) {
    const id = delivery.childDeliveryId;
    const message = delivery.message;
    if (message === undefined) {
      const { view } = await child.load();
      if (view.deliveries[id]?.status === "settled") continue;
      const pending = [...preceding];
      await child.transition({ at: new Date().toISOString(), commitId: `${id}:discard` }, (current) => {
        const queued = pending.filter((key) => current.deliveries[key]?.status === "admitted");
        return queued.length
          ? transition(
              queued.map((deliveryId) =>
                fact("delivery.settled", { deliveryId, outcome: "ignored", reason: "delegation-interrupted" }),
              ),
            )
          : { replayOf: id };
      });
      const current = (await child.load()).view;
      const turn = activeTurn(current);
      if (turn && pending.some((key) => current.deliveries[key]?.turnId === turn.turnId)) {
        await host.cancelTurn(child.sessionId, turn.turnId);
        if ((await child.load()).view.turns[turn.turnId]?.status !== "settled")
          throw new Error("Child interrupt is still pending");
      }
      await child.transition({ at: new Date().toISOString(), commitId: id }, (current) =>
        current.deliveries[id] || current.session.status === "ended"
          ? { replayOf: id }
          : transition([
              fact("delivery.admitted", { deliveryId: id, source: { control: TASK_INTERRUPT_TOOL_NAME } }),
              fact("delivery.settled", { deliveryId: id, outcome: "applied" }),
            ]),
      );
      continue;
    }
    preceding.add(id);
    const history =
      delivery === work.deliveries[0] && work.forkPosition !== null && !(await child.load()).view.deliveries[id]
        ? await host.readForkHistory(parent.sessionId, work.forkPosition)
        : undefined;
    await child.transition({ at: new Date().toISOString(), commitId: `${id}:admitted` }, (view) => {
      if (view.session.status === "ended" || view.deliveries[id]) return { replayOf: id };
      const steering =
        parentView.calls[delivery.callId]?.capability.name === "send_message" ? activeTurn(view) : undefined;
      const requester = turnRequester(parentView, work.parentTurnId);
      return transition([
        ...(view.session.status === "new" ? [fact("session.started", {})] : []),
        fact("delivery.admitted", {
          deliveryId: id,
          parts: [{ kind: "text", text: message }],
          history,
          principal: { type: "agent", id: parent.sessionId },
          source: steering
            ? { turnInput: "follow-up", targetTurnId: steering.turnId }
            : { channel: "delegation", onBehalfOf: requester },
        }),
      ]);
    });
  }
  if ((await parent.load()).view.tasks[taskId]?.status === "ended") {
    await finalizeSessionTree(child, host, "parent-task-ended");
    return;
  }
  await host.wake(work.childSessionId);
  const { view } = await child.load();
  const last = work.deliveries.at(-1);
  if (last && last.message === undefined && view.deliveries[last.childDeliveryId]?.outcome === "applied") {
    if (await settleDelegatedTask(work, { outcome: "cancelled", reason: "delegation-interrupted" }, parent))
      await host.wake(parent.sessionId);
    return;
  }
  const turnId = last && view.deliveries[last.childDeliveryId]?.turnId;
  const turn = turnId && view.turns[turnId];
  if (!turn || turn.status !== "settled") return;
  const parts = (turn.reply ?? []).flatMap((id) => {
    const part = view.contentParts[id];
    return part?.kind === "text" && typeof part.value === "string" ? [{ type: "text" as const, text: part.value }] : [];
  });
  const result =
    turn.outcome === "completed"
      ? { outcome: "completed" as const, output: { childSessionId: work.childSessionId, parts } }
      : turn.outcome === "cancelled"
        ? { outcome: "cancelled" as const, reason: turn.error?.message ?? "child-cancelled" }
        : {
            outcome: "failed" as const,
            error: turn.error ?? { code: "DELEGATED_CHILD_FAILED", message: "Delegated child failed" },
          };
  if (await settleDelegatedTask(work, result, parent)) await host.wake(parent.sessionId);
}
