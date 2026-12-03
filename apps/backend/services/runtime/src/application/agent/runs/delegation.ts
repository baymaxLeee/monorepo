import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { SessionKernel, transition, type DelegatedTaskSummary, type DelegationControlPort } from "@repo/agent-runtime";
import { eq } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError } from "../../errors.js";
import { getSessionRecord, runtimeSession } from "../../session-runtime.js";
import type { DelegationToolContext } from "../tools/context.js";

function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
}

export interface DelegatedChildDelivery {
  callId: string;
  childDeliveryId: string;
  message: string;
}

export interface DelegatedTaskWork {
  parentSessionId: string;
  parentTurnId: string;
  taskId: string;
  childSessionId: string;
  forkTurns: "none" | "all";
  deliveries: DelegatedChildDelivery[];
}

export interface DelegatedTaskTrace {
  name: string;
  status: string;
  model: string;
  steps: number;
  tools: Array<{
    id: string;
    name: string;
    label: string;
    status: string;
    input: unknown;
    output: unknown;
    error: string;
  }>;
  report: string;
  error: string;
}

export async function loadDelegatedTaskWork(
  parentSessionId: string,
  taskId: string,
  session = runtimeSession(parentSessionId),
): Promise<DelegatedTaskWork | null> {
  const view = (await session.load()).view;
  const task = view.tasks[taskId];
  if (!task || task.status === "ended") return null;
  const child = Object.values(view.childSessions).find(
    (candidate) => "taskId" in candidate.owner && candidate.owner.taskId === taskId,
  );
  if (!child) throw new Error(`delegated task ${taskId} has no ChildSession`);
  const starter = view.calls[task.startedBy.callId];
  const modelRun = starter && "modelRunId" in starter.owner ? view.modelRuns[starter.owner.modelRunId] : undefined;
  const parentTurnId = modelRun && "turnId" in modelRun.owner ? modelRun.owner.turnId : undefined;
  if (!parentTurnId) throw new Error(`delegated task ${taskId} has no owning Turn`);
  return {
    parentSessionId,
    parentTurnId,
    taskId,
    childSessionId: child.sessionId,
    forkTurns: child.stream === "all" ? "all" : "none",
    deliveries: (child.deliveries ?? []).map((delivery) => {
      const call = view.calls[delivery.callId];
      const input = call?.input as { message?: unknown } | undefined;
      if (typeof input?.message !== "string" || input.message.length === 0) {
        throw new Error(`delegation Call ${delivery.callId} has no persisted message`);
      }
      return { callId: delivery.callId, childDeliveryId: delivery.deliveryId, message: input.message };
    }),
  };
}

export function listRunningDelegatedTasks(): Promise<Array<{ parentSessionId: string; taskId: string }>> {
  return getDb()
    .select({ parentSessionId: sessionTasks.sessionId, taskId: sessionTasks.id })
    .from(sessionTasks)
    .where(eq(sessionTasks.status, "running"));
}

async function delegatedParent(sessionId: string) {
  const parents = await getDb()
    .select({ sessionId: sessionChildSessions.sessionId, taskId: sessionChildSessions.ownerId })
    .from(sessionChildSessions)
    .where(eq(sessionChildSessions.id, sessionId))
    .limit(2);
  if (parents.length > 1) throw new Error(`Child Session ${sessionId} has ambiguous parent ownership`);
  return parents[0];
}

export async function delegationCapabilityOwnerSessionId(sessionId: string): Promise<string> {
  const visited = new Set<string>();
  while (!visited.has(sessionId)) {
    visited.add(sessionId);
    const parent = await delegatedParent(sessionId);
    if (!parent) return sessionId;
    sessionId = parent.sessionId;
  }
  throw new Error("Cyclic delegated Session ownership");
}

export async function delegatedTaskTrace(parentSessionId: string, taskId: string): Promise<DelegatedTaskTrace> {
  const parent = (await runtimeSession(parentSessionId).load()).view;
  const task = parent.tasks[taskId];
  const child = Object.values(parent.childSessions).find((row) => "taskId" in row.owner && row.owner.taskId === taskId);
  if (!task || !child) throw new NotFoundError("delegated task not found");
  const childRecord = await getSessionRecord(child.sessionId).catch((error) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  });
  if (!childRecord) {
    return {
      name: task.name,
      status: task.outcome ?? "running",
      model: "",
      steps: 0,
      tools: [],
      report: "",
      error: task.error?.message ?? task.reason ?? "",
    };
  }
  const view = (await runtimeSession(child.sessionId).load()).view;
  const runs = Object.values(view.modelRuns).sort((left, right) => left.introducedAt - right.introducedAt);
  const turn = view.turns[view.session.latestTurnId ?? ""];
  return {
    name: task.name,
    status: task.outcome ?? "running",
    model: runs.at(-1)?.modelId ?? "",
    steps: runs.length,
    tools: Object.values(view.calls)
      .sort((left, right) => left.introducedAt - right.introducedAt)
      .map((call) => ({
        id: call.callId,
        name: call.capability.name,
        label: call.label ?? "",
        status: call.outcome ?? call.status,
        input: call.input ?? null,
        output: call.output ?? null,
        error: call.error?.message ?? call.reason ?? call.inputError?.message ?? "",
      })),
    report: (turn?.reply ?? [])
      .flatMap((id) => {
        const part = view.contentParts[id];
        return part?.kind === "text" && typeof part.value === "string" ? [part.value] : [];
      })
      .join("\n"),
    error: task.error?.message ?? task.reason ?? "",
  };
}
export async function settleDelegatedTask(
  work: DelegatedTaskWork,
  result:
    | { outcome: "completed"; output: unknown }
    | { outcome: "failed"; error: { code: string; message: string; name?: string } }
    | { outcome: "cancelled"; reason: string },
  session = runtimeSession(work.parentSessionId),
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
      return SessionKernel.completeTaskAssignment(view, {
        taskId: work.taskId,
        deliveryId: resultDeliveryId,
        result,
      });
    },
  );
  return committed.type === "committed";
}

function summary(view: Awaited<ReturnType<ReturnType<typeof runtimeSession>["load"]>>["view"]) {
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
  steer?(input: { childSessionId: string; deliveryId: string; message: string }): Promise<void>;
  interrupt(input: {
    parentSessionId: string;
    taskId: string;
    childSessionId: string;
  }): Promise<"interrupted" | "idle" | "ended">;
}

const passiveScheduler: DelegationSchedulerPort = {
  kick() {},
  async interrupt() {
    throw new Error("delegation scheduler is unavailable");
  },
};

function waitFingerprint(view: Awaited<ReturnType<ReturnType<typeof runtimeSession>["load"]>>["view"]): string {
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

/** Cloud host adapter for the shared durable Task/ChildSession protocol.
 * It writes only Session facts; execution scheduling is deliberately outside
 * the model tool and may be resumed by the host worker after the commit. */
export function createSessionDelegationPort(
  owner: {
    sessionId: string;
    turnId: string;
    attemptEpoch: number;
  },
  scheduler: DelegationSchedulerPort = passiveScheduler,
  session = runtimeSession(owner.sessionId),
): DelegationControlPort<DelegationToolContext> {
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
          const existing = view.tasks[taskId];
          if (existing) {
            const child = view.childSessions[childSessionId];
            const delivery = child?.deliveries?.find((candidate) => candidate.deliveryId === childDeliveryId);
            if (
              existing.kind !== "agent" ||
              existing.name !== input.taskName ||
              existing.startedBy.callId !== input.callId ||
              child?.name !== input.taskName ||
              child.stream !== input.forkTurns ||
              !("taskId" in child.owner) ||
              child.owner.taskId !== taskId ||
              delivery?.callId !== input.callId
            ) {
              throw new Error(`delegation command ${input.callId} conflicts with persisted Task ${taskId}`);
            }
            return { replayOf: taskId };
          }
          const call = view.calls[input.callId];
          if (!call) throw new Error(`delegation Call ${input.callId} does not exist`);
          const persisted = call.input as { task_name?: unknown; message?: unknown; fork_turns?: unknown } | undefined;
          if (
            persisted?.task_name !== input.taskName ||
            persisted.message !== input.message ||
            persisted.fork_turns !== input.forkTurns
          ) {
            throw new Error(`delegation Call ${input.callId} input does not match the persisted command`);
          }
          return SessionKernel.startTask(view, {
            callId: input.callId,
            taskId,
            kind: "agent",
            name: input.taskName,
            child: {
              deliveryId: childDeliveryId,
              name: input.taskName,
              sessionId: childSessionId,
              stream: input.forkTurns,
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
        const parent = await delegatedParent(owner.sessionId);
        if (!parent) throw new Error("This Session has no parent");
        const deliveryId = stableId("agent-message", owner.sessionId, input.callId);
        await runtimeSession(parent.sessionId).transition(
          { at: new Date().toISOString(), commitId: deliveryId },
          (view) => {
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
          },
        );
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
        return SessionKernel.startTaskCall(view, {
          callId: input.callId,
          taskId: task.taskId,
          childDelivery: { deliveryId: childDeliveryId, sessionId: child.sessionId },
          receipt: { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" },
        });
      });
      if (input.mode === "queue")
        await scheduler.steer?.({
          childSessionId: child.sessionId,
          deliveryId: childDeliveryId,
          message: input.message,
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
      if (task.status === "ended") return { taskId: task.taskId, status: "ended" };
      const projection = await session.load();
      const child = Object.values(projection.view.childSessions).find(
        (candidate) => "taskId" in candidate.owner && candidate.owner.taskId === task.taskId,
      );
      if (!child) throw new Error(`delegated task ${task.taskId} has no ChildSession`);
      const status = await scheduler.interrupt({
        parentSessionId: owner.sessionId,
        taskId: task.taskId,
        childSessionId: child.sessionId,
      });
      return { taskId: task.taskId, status };
    },

    async list(_input, signal) {
      signal?.throwIfAborted();
      return { tasks: summary((await session.load()).view) };
    },
  };
}
