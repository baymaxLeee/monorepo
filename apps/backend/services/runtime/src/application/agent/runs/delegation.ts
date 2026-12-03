import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { SessionKernel, type DelegatedTaskSummary, type DelegationControlPort } from "@repo/agent-runtime";
import { and, desc, eq } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessionTurnAttempts } from "../../../infrastructure/persistence/schema.js";
import { runtimeSession } from "../../session-runtime.js";
import type { DelegationToolContext } from "../tools/context.js";
import type { RunLeaseToken } from "./physical.js";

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

export async function delegationCapabilityOwnerSessionId(sessionId: string): Promise<string> {
  const parents = await getDb()
    .select({ sessionId: sessionChildSessions.sessionId })
    .from(sessionChildSessions)
    .where(eq(sessionChildSessions.id, sessionId))
    .limit(2);
  if (parents.length === 0) return sessionId;
  if (parents.length !== 1) throw new Error(`Child Session ${sessionId} has ambiguous parent ownership`);
  return parents[0]!.sessionId;
}

export async function settleDelegatedTask(
  work: Pick<DelegatedTaskWork, "parentSessionId" | "parentTurnId" | "taskId">,
  result:
    | { outcome: "completed"; output: unknown }
    | { outcome: "failed"; error: { code: string; message: string; name?: string } }
    | { outcome: "cancelled"; reason: string },
  deps: {
    session(parentSessionId: string): ReturnType<typeof runtimeSession>;
    latestAttempt(
      parentSessionId: string,
      parentTurnId: string,
    ): Promise<{
      attemptEpoch: bigint;
      nextSettingsRevision: bigint;
      workspaceGeneration: string;
    } | null>;
    now(): Date;
    ownerToken(): string;
  } = {
    session: runtimeSession,
    async latestAttempt(parentSessionId, parentTurnId) {
      const [latest] = await getDb()
        .select()
        .from(sessionTurnAttempts)
        .where(and(eq(sessionTurnAttempts.sessionId, parentSessionId), eq(sessionTurnAttempts.turnId, parentTurnId)))
        .orderBy(desc(sessionTurnAttempts.attemptEpoch))
        .limit(1);
      return latest ?? null;
    },
    now: () => new Date(),
    ownerToken: randomUUID,
  },
): Promise<RunLeaseToken | null> {
  const session = deps.session(work.parentSessionId);
  const loaded = await session.load();
  const task = loaded.view.tasks[work.taskId];
  if (!task || task.status === "ended") return null;
  const calls = Object.values(loaded.view.calls).filter(
    (call) => call.status !== "settled" && call.taskId === work.taskId,
  );
  if (calls.length === 0) throw new Error(`delegated task ${work.taskId} has no running Calls`);
  const latest = await deps.latestAttempt(work.parentSessionId, work.parentTurnId);
  if (!latest) throw new Error(`delegated parent Turn ${work.parentTurnId} has no physical attempt`);
  const attemptEpoch = latest.attemptEpoch + 1n;
  const startedAt = deps.now().toISOString();
  const deliveryId = stableId("task-result", work.parentSessionId, work.taskId);
  const committed = await session.startTurnAttempt(
    { at: startedAt, commitId: `${work.taskId}:result` },
    {
      turnId: work.parentTurnId,
      attemptEpoch: Number(attemptEpoch),
      operation: "interaction-response",
      ownerToken: deps.ownerToken(),
      historyRevision: loaded.position,
      settingsRevision: Number(latest.nextSettingsRevision),
      nextSettingsRevision: Number(latest.nextSettingsRevision),
      workspaceGeneration: (BigInt(latest.workspaceGeneration) + 1n).toString(),
      status: "running",
      startedAt,
    },
    (view) => {
      const current = view.tasks[work.taskId];
      if (!current || current.status === "ended") return { replayOf: work.taskId };
      const settled = SessionKernel.settleTask(view, {
        taskId: work.taskId,
        callIds: calls.map((call) => call.callId),
        deliveryId,
        endTask: true,
        result,
        consume: {
          turnId: work.parentTurnId,
          parts: [{ kind: "text", text: JSON.stringify(result) }],
        },
      });
      return settled;
    },
  );
  return committed.type === "committed"
    ? { sessionId: work.parentSessionId, runId: work.parentTurnId, attemptEpoch }
    : null;
}

function summary(view: Awaited<ReturnType<ReturnType<typeof runtimeSession>["load"]>>["view"]) {
  return Object.values(view.tasks).map(
    (task): DelegatedTaskSummary => ({
      taskId: task.taskId,
      name: task.name,
      status: task.status === "ended" ? "ended" : "working",
      childSessionId: Object.values(view.childSessions).find(
        (child) => "taskId" in child.owner && child.owner.taskId === task.taskId,
      )?.sessionId,
    }),
  );
}

export interface DelegationSchedulerPort {
  kick(input: { parentSessionId: string; taskId: string }): void;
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
        });
      });
      scheduler.kick({ parentSessionId: owner.sessionId, taskId: task.taskId });
      return { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" };
    },

    async wait(input, signal) {
      signal?.throwIfAborted();
      const initial = await session.load();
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
      await attemptSession.transition(
        { at: new Date().toISOString(), commitId: `${input.callId}:interrupting` },
        (view) => SessionKernel.startTaskCall(view, { callId: input.callId, taskId: task.taskId }),
      );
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
