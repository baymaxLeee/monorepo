import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { DelegatedTaskSummary, DelegationControlPort } from "../../tools/delegation/task-control.js";
import { SessionCommands } from "../commands.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import { transition } from "../machine/commit.js";
export function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
}

function summary(view: SessionView) {
  return Object.values(view.tasks).map(
    (task): DelegatedTaskSummary => ({
      taskId: task.taskId,
      name: task.name,
      status: task.status === "running" ? "working" : task.status,
      childSessionId: Object.values(view.childSessions).find(
        (child) => "taskId" in child.owner && child.owner.taskId === task.taskId,
      )?.sessionId,
    }),
  );
}

export interface DelegationSchedulerPort {
  kick(input: { parentSessionId: string; taskId: string }): void;
}

function waitFingerprint(view: SessionView): string {
  return JSON.stringify({
    tasks: Object.values(view.tasks).map(({ taskId, status, outcome }) => ({ taskId, status, outcome })),
    inbox: Object.values(view.deliveries)
      .filter((d) => d.status === "admitted")
      .map((d) => d.deliveryId),
    children: Object.values(view.childSessions).map(({ sessionId, deliveries }) => ({
      sessionId,
      deliveries: (deliveries ?? []).map(({ deliveryId }) => deliveryId),
    })),
  });
}

export function delegatedTaskControls<C extends Record<string, unknown>>(
  owner: { sessionId: string; turnId: string; attemptEpoch: number },
  scheduler: DelegationSchedulerPort,
  session: StoredRuntimeSession,
  directory: {
    parentOf(id: string): Promise<{ sessionId: string; taskId: string } | null | undefined>;
    open(id: string): StoredRuntimeSession;
    wake(id: string): Promise<void>;
  },
): DelegationControlPort<C> {
  const attemptSession = session.forTurnAttempt(owner.turnId, owner.attemptEpoch);
  const taskByTarget = async (target: string) => {
    const projection = await session.load();
    const task =
      projection.view.tasks[target] ??
      Object.values(projection.view.tasks).find((candidate) => candidate.name === target);
    if (!task) throw new Error(`delegated task ${target} does not exist`);
    return { projection, task };
  };

  return {
    async spawn(input, signal) {
      signal?.throwIfAborted();
      const taskId = stableId("task", owner.sessionId, input.callId);
      const childSessionId = stableId("child", owner.sessionId, input.callId);
      const childDeliveryId = stableId("delivery", childSessionId, input.callId);
      const admission = await attemptSession.transition(
        { at: new Date().toISOString(), commitId: `${taskId}:started` },
        (view) => {
          const call = view.calls[input.callId];
          if (!call) throw new Error(`delegation Call ${input.callId} does not exist`);
          const persisted = call.input as { task_name?: unknown; message?: unknown; fork_turns?: unknown } | undefined;
          if (
            persisted?.task_name !== input.taskName ||
            persisted.message !== input.message ||
            (persisted.fork_turns ?? "none") !== input.forkTurns
          ) {
            throw new Error(`delegation Call ${input.callId} input does not match the persisted command`);
          }
          const existing = view.tasks[taskId];
          if (existing) {
            const child = view.childSessions[childSessionId];
            const delivery = child?.deliveries?.find((candidate) => candidate.deliveryId === childDeliveryId);
            if (
              existing.kind !== "agent" ||
              existing.name !== input.taskName ||
              existing.startedBy.callId !== input.callId ||
              child?.name !== input.taskName ||
              !("taskId" in child.owner) ||
              child.owner.taskId !== taskId ||
              delivery?.callId !== input.callId
            ) {
              throw new Error(`delegation command ${input.callId} conflicts with persisted Task ${taskId}`);
            }
            return { replayOf: taskId };
          }
          return SessionCommands.startTask(view, {
            callId: input.callId,
            taskId,
            kind: "agent",
            name: input.taskName,
            child: {
              deliveryId: childDeliveryId,
              name: input.taskName,
              sessionId: childSessionId,
            },
          });
        },
      );
      if (admission.type === "committed") scheduler.kick({ parentSessionId: owner.sessionId, taskId });
      return { taskId, childSessionId, name: input.taskName };
    },

    async send(input, signal) {
      signal?.throwIfAborted();
      if (input.target === "parent") {
        const parent = await directory.parentOf(owner.sessionId);
        if (!parent) throw new Error("This Session has no parent");
        const deliveryId = stableId("agent-message", owner.sessionId, input.callId);
        await directory
          .open(parent.sessionId)
          .transition({ at: new Date().toISOString(), commitId: deliveryId }, (view) => {
            const task = view.tasks[parent.taskId];
            if (!task || task.status === "ended") throw new Error("The delegated task has ended");
            if (view.deliveries[deliveryId]) return { replayOf: deliveryId };
            return transition([
              {
                type: "delivery.admitted",
                data: {
                  deliveryId,
                  source: { taskId: task.taskId, callId: task.startedBy.callId },
                  parts: [{ kind: "text", text: `Message from ${task.name}: ${input.message}` }],
                },
              },
            ]);
          });
        await directory.wake(parent.sessionId);
        return { taskId: parent.taskId, status: "queued" };
      }
      const { projection, task } = await taskByTarget(input.target);
      if (task.status === "ended") throw new Error(`delegated task ${task.taskId} already ended`);
      const child = Object.values(projection.view.childSessions).find(
        (candidate) => "taskId" in candidate.owner && candidate.owner.taskId === task.taskId,
      );
      if (!child) throw new Error(`delegated task ${task.taskId} has no ChildSession`);
      const childDeliveryId = stableId("delivery", child.sessionId, input.callId);
      await attemptSession.transition({ at: new Date().toISOString(), commitId: `${childDeliveryId}:sent` }, (view) => {
        return SessionCommands.startTaskCall(view, {
          callId: input.callId,
          taskId: task.taskId,
          childDelivery: { deliveryId: childDeliveryId, sessionId: child.sessionId },
          receipt: { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" },
        });
      });
      scheduler.kick({ parentSessionId: owner.sessionId, taskId: task.taskId });
      return { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" };
    },

    async wait(input, signal) {
      signal?.throwIfAborted();
      const initial = await session.load();
      if (
        Object.values(initial.view.deliveries).some((d) => d.status === "admitted" && d.source && "taskId" in d.source)
      )
        return { status: "activity", tasks: summary(initial.view) };
      if (
        Object.values(initial.view.deliveries).some(
          (row) => row.status === "admitted" && row.principal?.type === "user",
        )
      ) {
        return { status: "input", tasks: summary(initial.view) };
      }
      const fingerprint = waitFingerprint(initial.view);
      const userDeliveries = new Set(
        Object.values(initial.view.deliveries)
          .filter((delivery) => delivery.principal?.type === "user")
          .map((delivery) => delivery.deliveryId),
      );
      const timeoutMs = input.timeoutMs ?? 30_000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await delay(Math.min(100, Math.max(1, deadline - Date.now())), undefined, { signal });
        const current = await session.load();
        const newInput = Object.values(current.view.deliveries).some(
          (delivery) => delivery.principal?.type === "user" && !userDeliveries.has(delivery.deliveryId),
        );
        if (newInput) return { status: "input", tasks: summary(current.view) };
        if (waitFingerprint(current.view) !== fingerprint) {
          return { status: "activity", tasks: summary(current.view) };
        }
      }
      return { status: "timeout", tasks: summary((await session.load()).view) };
    },

    async interrupt(input, signal) {
      signal?.throwIfAborted();
      const { task } = await taskByTarget(input.target);
      const receipt = { taskId: task.taskId, status: "interrupted" as const };
      const deliveryId = stableId("interrupt", owner.sessionId, input.callId);
      let status: "interrupted" | "idle" | "ended" = "interrupted";
      await attemptSession.transition({ at: new Date().toISOString(), commitId: deliveryId }, (view) => {
        const child = Object.values(view.childSessions).find(
          (row) => "taskId" in row.owner && row.owner.taskId === task.taskId,
        );
        if (!child) throw new Error(`Delegated Task ${task.taskId} has no child`);
        if (child.deliveries?.some((row) => row.deliveryId === deliveryId)) return { replayOf: deliveryId };
        const current = view.tasks[task.taskId]!;
        if (current.status !== "running") {
          status = current.status;
          return { replayOf: task.taskId };
        }
        const call = view.calls[input.callId];
        if (call?.capability.name !== "interrupt_agent") throw new Error("Interrupt requires its admitted Call");
        return SessionCommands.startTaskCall(view, {
          callId: input.callId,
          taskId: task.taskId,
          childDelivery: { sessionId: child.sessionId, deliveryId },
          receipt,
        });
      });
      scheduler.kick({ parentSessionId: owner.sessionId, taskId: task.taskId });
      return { taskId: task.taskId, status };
    },

    async list(_input, signal) {
      signal?.throwIfAborted();
      return { tasks: summary((await session.load()).view) };
    },
  };
}
