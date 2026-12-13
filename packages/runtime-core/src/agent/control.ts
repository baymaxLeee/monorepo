import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { SessionCommands } from "../execution/session-commands.js";
import { finalizeSessionTree, type SessionCleanupHost } from "../execution/session/finalization.js";
import type { StoredRuntimeSession } from "../execution/session/session.js";
import { fact, transition } from "../harness/session-machine/commit.js";
import { parentMessageReceipt } from "../harness/session-machine/tasks.js";
import type { ImportedMessage } from "../protocol/session-events/families/delivery.js";
import {
  activeTurn,
  callModelRun,
  callTurn,
  isAgentMailboxMessage,
  isTurnFollowUp,
  taskAssignmentTurn,
  turnRequester,
} from "../protocol/session-projection/selectors.js";
import type { DeliveryRow, SessionView } from "../protocol/session-projection/tables.js";
import { TASK_INTERRUPT_TOOL_NAME } from "../protocol/task-tools.js";
import type { AgentTaskSummary, AgentToolPort } from "../tools/delegation/agent-tools.js";
import { sessionExecPolicyRules, type SessionExecPolicyRule } from "./exec-policy-rules.js";
import { renderAgentAssignment } from "./prompt.js";
export function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
}

function summary(view: SessionView) {
  return Object.values(view.tasks).map(
    (task): AgentTaskSummary => ({
      taskId: task.taskId,
      name: task.name,
      status: task.status === "running" ? "working" : task.status,
      childSessionId: Object.values(view.childSessions).find(
        (child) => "taskId" in child.owner && child.owner.taskId === task.taskId,
      )?.sessionId,
    }),
  );
}

function inputActivity(source: DeliveryRow["source"], turnId: string) {
  if (isTurnFollowUp(source, turnId)) return "input";
  if (isAgentMailboxMessage(source)) return "activity";
  return undefined;
}

function bindAgentTools<C extends Record<string, unknown>>(
  owner: { sessionId: string; turnId: string; attemptEpoch: number },
  schedule: (parentSessionId: string, taskId: string) => void,
  session: StoredRuntimeSession,
  directory: {
    parentOf(id: string): Promise<{ sessionId: string; taskId: string } | null | undefined>;
  },
): AgentToolPort<C> {
  const attemptSession = session.forTurnAttempt(owner.turnId, owner.attemptEpoch);
  const taskByTarget = async (target: string) => {
    const projection = await session.load();
    const direct = projection.view.tasks[target];
    const named = Object.values(projection.view.tasks).filter((candidate) => candidate.name === target);
    if (!direct && named.length > 1) throw new Error(`delegated task name ${target} is ambiguous; use a task id`);
    const task = direct ?? named[0];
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
          if (Object.values(view.tasks).some((task) => task.name === input.taskName)) {
            throw new Error(`delegated task name ${input.taskName} already exists in this Session`);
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
      if (admission.type === "committed") schedule(owner.sessionId, taskId);
      return { taskId, childSessionId, name: input.taskName };
    },

    async send(input, signal) {
      signal?.throwIfAborted();
      if (input.target === "parent") {
        if (input.mode !== "queue") throw new Error("followup_task requires a delegated child target");
        const parent = await directory.parentOf(owner.sessionId);
        if (!parent) throw new Error("This Session has no parent");
        const deliveryId = stableId("agent-message", owner.sessionId, input.callId);
        // The queue-only delivery and its receipt share the source fence.
        // The parent publisher observes the commit without starting a Turn.
        await attemptSession.transition(
          { at: new Date().toISOString(), commitId: deliveryId },
          (source) => {
            signal?.throwIfAborted();
            const current = source.calls[input.callId];
            const command = current?.input as { target?: unknown; message?: unknown } | undefined;
            if (
              current?.status !== "requested" ||
              current.executionOwner !== "runtime" ||
              current.capability.name !== "send_message" ||
              callTurn(source, current) !== owner.turnId ||
              command?.target !== "parent" ||
              command.message !== input.message
            )
              throw new Error("Upstream message does not match the admitted send_message Call");
            return parentMessageReceipt(input.callId, parent.taskId);
          },
          {
            sessionId: parent.sessionId,
            admit(view) {
              const task = view.tasks[parent.taskId];
              const child = view.childSessions[owner.sessionId];
              if (
                view.session.status !== "open" ||
                !task ||
                task.status === "ended" ||
                !child ||
                !("taskId" in child.owner) ||
                child.owner.taskId !== task.taskId
              )
                throw new Error("The delegated task has ended");
              return transition([
                {
                  type: "delivery.admitted",
                  data: {
                    deliveryId,
                    source: {
                      agentMessage: {
                        callId: input.callId,
                        sender: "child",
                        taskId: task.taskId,
                        taskName: task.name,
                      },
                    },
                    parts: [{ kind: "text", text: input.message }],
                  },
                },
              ]);
            },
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
        const call = view.calls[input.callId];
        const expectedTool = input.mode === "queue" ? "send_message" : "followup_task";
        if (call?.capability.name !== expectedTool) throw new Error(`${expectedTool} requires its admitted Call`);
        const currentTask = view.tasks[task.taskId];
        if (!currentTask || currentTask.status === "ended")
          throw new Error(`delegated task ${task.taskId} already ended`);
        if (input.mode === "queue" && currentTask.status !== "running")
          throw new Error(
            `send_message requires delegated task ${task.taskId} to be running; use followup_task for idle continuation`,
          );
        if (input.mode === "follow-up" && currentTask.status !== "idle")
          throw new Error(`followup_task requires delegated task ${task.taskId} to be idle`);
        return SessionCommands.startTaskCall(view, {
          callId: input.callId,
          taskId: task.taskId,
          childDelivery: { deliveryId: childDeliveryId, sessionId: child.sessionId },
          receipt: { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" },
        });
      });
      schedule(owner.sessionId, task.taskId);
      return { taskId: task.taskId, status: input.mode === "follow-up" ? "triggered" : "queued" };
    },

    async wait(input, signal) {
      signal?.throwIfAborted();
      const initial = await session.load();
      signal?.throwIfAborted();
      const pending = Object.values(initial.view.deliveries)
        .filter((row) => row.status === "admitted")
        .map((row) => inputActivity(row.source, owner.turnId))
        .find((activity) => activity !== undefined);
      if (pending) return { status: pending, tasks: summary(initial.view) };

      const assignments = Object.values(initial.view.tasks).filter(
        (task) => task.kind === "agent" && taskAssignmentTurn(initial.view, task) === owner.turnId,
      );
      const running = new Set(assignments.filter((task) => task.status === "running").map((task) => task.taskId));
      if (assignments.length && !running.size) return { status: "activity", tasks: summary(initial.view) };

      const waitCall = initial.view.calls[input.callId];
      const runId = waitCall && callModelRun(initial.view, waitCall);
      // The model may have issued wait before one of several assignments finished.
      const completed = new Set(assignments.filter((task) => task.status !== "running").map((task) => task.taskId));
      const cursor = completed.size && runId ? initial.view.modelRuns[runId]!.introducedAt : initial.position;
      const stop = new AbortController();
      const watching = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      const timeout = setTimeout(() => stop.abort(), input.timeoutMs ?? 30_000);
      let status: "activity" | "input" | "timeout" = "timeout";
      try {
        let position = cursor;
        for await (const line of session.streamJournal(cursor, watching)) {
          const historical = position++ < initial.position;
          for (const fact of line.facts) {
            if (fact.type === "task.idled" || fact.type === "task.ended") {
              if ((historical ? completed : running).has(fact.data.taskId)) status = "activity";
            } else if (!historical && fact.type === "delivery.admitted") {
              status = inputActivity(fact.data.source, owner.turnId) ?? status;
            }
            if (status !== "timeout") break;
          }
          if (status !== "timeout") break;
        }
        signal?.throwIfAborted();
        return { status, tasks: summary((await session.load()).view) };
      } finally {
        clearTimeout(timeout);
        stop.abort();
      }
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
        if (call?.capability.name !== TASK_INTERRUPT_TOOL_NAME) throw new Error("Interrupt requires its admitted Call");
        return SessionCommands.startTaskCall(view, {
          callId: input.callId,
          taskId: task.taskId,
          childDelivery: { sessionId: child.sessionId, deliveryId },
          receipt,
        });
      });
      schedule(owner.sessionId, task.taskId);
      return { taskId: task.taskId, status };
    },

    async list(_input, signal) {
      signal?.throwIfAborted();
      return { tasks: summary((await session.load()).view) };
    },
  };
}

export type AgentDeliveryMode = "queue-only" | "wake-worker" | "trigger-turn" | "interrupt";

export type AgentChildDelivery =
  | {
      callId: string;
      childDeliveryId: string;
      kind: "assignment" | "message";
      message: string;
      mode: Exclude<AgentDeliveryMode, "interrupt">;
    }
  | {
      callId: string;
      childDeliveryId: string;
      mode: "interrupt";
    };

export interface AgentTaskWork {
  parentSessionId: string;
  parentTurnId: string;
  taskId: string;
  taskName: string;
  childSessionId: string;
  forkPosition: number | null;
  deliveries: AgentChildDelivery[];
}

export interface AgentTreeHost extends SessionCleanupHost {
  open(sessionId: string): StoredRuntimeSession;
  parentOf(sessionId: string): Promise<{ sessionId: string; taskId: string } | null | undefined>;
  openChild(work: AgentTaskWork): Promise<StoredRuntimeSession>;
  readForkHistory(sessionId: string, beforePosition: number): Promise<readonly ImportedMessage[]>;
  wake(sessionId: string): Promise<void>;
  waitBeforeRetry?(attempt: number, signal: AbortSignal): Promise<void>;
  onError?(error: unknown, work: { parentSessionId: string; taskId: string }): void;
}

async function defaultRetryDelay(attempt: number, signal: AbortSignal): Promise<void> {
  const delay = Math.min(250 * 2 ** Math.min(attempt - 1, 7), 30_000);
  await sleep(delay, undefined, { ref: false, signal });
}

export async function readAgentWork(
  parentSessionId: string,
  taskId: string,
  session: StoredRuntimeSession,
): Promise<AgentTaskWork | null> {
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
    taskName: task.name,
    childSessionId: child.sessionId,
    forkPosition: spawn?.fork_turns === "all" ? child.introducedAt : null,
    deliveries: (child.deliveries ?? []).map((delivery) => {
      const call = view.calls[delivery.callId];
      if (call?.capability.name === TASK_INTERRUPT_TOOL_NAME)
        return { callId: delivery.callId, childDeliveryId: delivery.deliveryId, mode: "interrupt" };
      const input = call?.input as { message?: unknown } | undefined;
      if (typeof input?.message !== "string" || input.message.length === 0)
        throw new Error(`delegation Call ${delivery.callId} has no persisted message`);
      const mode =
        call.capability.name === "send_message"
          ? "wake-worker"
          : call.capability.name === "spawn_agent" || call.capability.name === "followup_task"
            ? "trigger-turn"
            : undefined;
      if (!mode) throw new Error(`delegation Call ${delivery.callId} has unsupported delivery semantics`);
      return input.message === undefined
        ? { callId: delivery.callId, childDeliveryId: delivery.deliveryId, mode: "interrupt" as const }
        : {
            callId: delivery.callId,
            childDeliveryId: delivery.deliveryId,
            kind: call.capability.name === "spawn_agent" ? ("assignment" as const) : ("message" as const),
            message: input.message,
            mode: mode as Exclude<AgentDeliveryMode, "interrupt">,
          };
    }),
  };
}

export async function publishAgentCompletion(
  work: AgentTaskWork,
  result:
    | { outcome: "completed" }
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

export class AgentTreeController<C extends Record<string, unknown> = Record<string, never>> {
  private readonly stopped = new AbortController();
  private readonly watched = new Map<string, { readonly stop: AbortController; readonly done: Promise<void> }>();
  private readonly scheduled = new Map<
    string,
    {
      dirty: boolean;
      wake?: AgentTreeHost["wake"];
      done: Promise<void>;
    }
  >();

  constructor(private readonly host: AgentTreeHost) {}

  /** Read shared command rules through the durable tree; approval caches and permission grants remain local. */
  async readExecPolicyRules(sessionId: string): Promise<readonly SessionExecPolicyRule[]> {
    const ancestors = new Set<string>();
    let root = sessionId;
    for (;;) {
      if (ancestors.has(root)) throw new Error("Agent session tree contains a cycle");
      ancestors.add(root);
      const parent = await this.host.parentOf(root);
      if (!parent) break;
      const view = (await this.host.open(parent.sessionId).load()).view;
      const link = view.childSessions[root];
      if (!link || !("taskId" in link.owner) || link.owner.taskId !== parent.taskId)
        throw new Error("Agent session parent relationship is invalid");
      root = parent.sessionId;
    }
    const result: SessionExecPolicyRule[] = [];
    const seen = new Set<string>();
    const visit = async (source: StoredRuntimeSession): Promise<void> => {
      if (seen.has(source.sessionId)) throw new Error("Agent session tree contains duplicate membership");
      seen.add(source.sessionId);
      const { view } = await source.load();
      if (source.sessionId === root && view.session.status !== "open") return;
      if (source.sessionId !== sessionId) result.push(...sessionExecPolicyRules(view));
      for (const link of Object.values(view.childSessions)) {
        if (!("taskId" in link.owner)) continue;
        const child = await this.host.findChild(link.sessionId);
        if (!child) continue; // The spawn journal may precede physical ChildSession creation.
        const childView = (await child.load()).view;
        if (childView.session.status === "new") continue;
        if (
          childView.session.parent?.sessionId !== source.sessionId ||
          childView.session.parent.callId !== view.tasks[link.owner.taskId]?.startedBy.callId
        )
          throw new Error("Agent child journal does not belong to its parent");
        await visit(child);
      }
    };
    await visit(this.host.open(root));
    return result;
  }

  tools(
    owner: { sessionId: string; turnId: string; attemptEpoch: number },
    session = this.host.open(owner.sessionId),
    wake?: AgentTreeHost["wake"],
  ): AgentToolPort<C> {
    return bindAgentTools<C>(
      owner,
      (parentSessionId, taskId) => this.schedule(parentSessionId, taskId, wake),
      session,
      {
        parentOf: (id) => this.host.parentOf(id),
      },
    );
  }

  schedule(parentSessionId: string, taskId: string, wake?: AgentTreeHost["wake"]): void {
    if (this.stopped.signal.aborted) return;
    const key = `${parentSessionId}\0${taskId}`;
    const active = this.scheduled.get(key);
    if (active) {
      active.dirty = true;
      if (wake) active.wake = wake;
      return;
    }
    const state = { dirty: false, wake, done: Promise.resolve() };
    this.scheduled.set(key, state);
    state.done = this.drainScheduled(key, parentSessionId, taskId, state);
  }

  async close(): Promise<void> {
    this.stopped.abort();
    for (const { stop } of this.watched.values()) stop.abort();
    await Promise.all([
      ...Array.from(this.scheduled.values(), ({ done }) => done),
      ...Array.from(this.watched.values(), ({ done }) => done),
    ]);
  }

  private async drainScheduled(
    key: string,
    parentSessionId: string,
    taskId: string,
    state: { dirty: boolean; wake?: AgentTreeHost["wake"] },
  ): Promise<void> {
    let failures = 0;
    const signal = this.stopped.signal;
    try {
      do {
        state.dirty = false;
        const wake = state.wake;
        state.wake = undefined;
        try {
          await this.reconcile(parentSessionId, taskId, wake);
          failures = 0;
        } catch (error) {
          if (signal.aborted) return;
          // A queued attempt may outlive deletion of its whole Session tree.
          // A failed lookup is transient. Only a confirmed absence is terminal.
          const parent = await this.host.findChild(parentSessionId).catch(() => undefined);
          if (parent === null) {
            this.stopWatching(parentSessionId, taskId);
            return;
          }
          if (signal.aborted) return;
          this.host.onError?.(error, { parentSessionId, taskId });
          try {
            await (this.host.waitBeforeRetry ?? defaultRetryDelay)(++failures, signal);
          } catch (retryError) {
            if (!signal.aborted) this.host.onError?.(retryError, { parentSessionId, taskId });
            return;
          }
          state.dirty = true;
        }
      } while (state.dirty && !signal.aborted);
    } finally {
      this.scheduled.delete(key);
    }
  }

  async reconcile(parentSessionId: string, taskId: string, wake = (id: string) => this.host.wake(id)): Promise<void> {
    const parent = this.host.open(parentSessionId);
    const work = await readAgentWork(parentSessionId, taskId, parent);
    if (!work) {
      const { view } = await parent.load();
      const task = view.tasks[taskId];
      if (!task) {
        this.stopWatching(parentSessionId, taskId);
        return;
      }
      const ref = Object.values(view.childSessions).find((row) => "taskId" in row.owner && row.owner.taskId === taskId);
      const child = ref && (await this.host.findChild(ref.sessionId));
      if (child) {
        if (task.status === "ended") await finalizeSessionTree(child, this.host, "parent-task-ended");
      }
      this.stopWatching(parentSessionId, taskId);
      return;
    }
    const child = await this.host.openChild(work);
    const { view: parentView } = await parent.load();
    if (parentView.tasks[taskId]?.status === "ended") {
      await finalizeSessionTree(child, this.host, "parent-task-ended");
      return;
    }
    if (parentView.tasks[taskId]?.status !== "running") return;
    const preceding = new Set<string>();
    for (const delivery of work.deliveries) {
      const id = delivery.childDeliveryId;
      if (delivery.mode === "interrupt") {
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
          await this.host.cancelTurn(child.sessionId, turn.turnId);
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
          ? await this.host.readForkHistory(parent.sessionId, work.forkPosition)
          : undefined;
      await child.transition({ at: new Date().toISOString(), commitId: `${id}:admitted` }, (view) => {
        if (view.session.status === "ended" || view.deliveries[id]) return { replayOf: id };
        const steering = delivery.mode === "trigger-turn" ? activeTurn(view) : undefined;
        const requester = turnRequester(parentView, work.parentTurnId);
        return transition([
          ...(view.session.status === "new"
            ? [
                fact("session.started", {
                  parent: { sessionId: parent.sessionId, callId: parentView.tasks[taskId]!.startedBy.callId },
                }),
              ]
            : []),
          fact("delivery.admitted", {
            deliveryId: id,
            parts: [
              {
                kind: "text",
                text:
                  delivery.kind === "assignment"
                    ? renderAgentAssignment({
                        taskId: work.taskId,
                        taskName: work.taskName,
                        parentSessionId: work.parentSessionId,
                        message: delivery.message,
                      })
                    : delivery.message,
              },
            ],
            history,
            principal: { type: "agent", id: parent.sessionId },
            source:
              delivery.kind === "message"
                ? {
                    onBehalfOf: requester,
                    agentMessage: {
                      callId: delivery.callId,
                      sender: "parent",
                      taskId: work.taskId,
                      taskName: work.taskName,
                    },
                    ...(steering ? { turnInput: "follow-up" as const, targetTurnId: steering.turnId } : {}),
                  }
                : steering
                  ? { turnInput: "follow-up", targetTurnId: steering.turnId }
                  : { channel: "delegation", onBehalfOf: requester },
          }),
        ]);
      });
    }
    if ((await parent.load()).view.tasks[taskId]?.status === "ended") {
      await finalizeSessionTree(child, this.host, "parent-task-ended");
      return;
    }
    const latest = work.deliveries.at(-1);
    const beforeWake = await child.load();
    this.watchChild(parentSessionId, taskId, child, beforeWake.position);
    if (
      latest &&
      beforeWake.view.deliveries[latest.childDeliveryId]?.status === "admitted" &&
      (latest.mode === "wake-worker" || latest.mode === "trigger-turn" || latest.mode === "interrupt")
    )
      await wake(work.childSessionId);
    const { view } = await child.load();
    if (latest?.mode === "interrupt" && view.deliveries[latest.childDeliveryId]?.outcome === "applied") {
      await publishAgentCompletion(work, { outcome: "cancelled", reason: "delegation-interrupted" }, parent);
      return;
    }
    const turnId = latest && view.deliveries[latest.childDeliveryId]?.turnId;
    const turn = turnId && view.turns[turnId];
    if (!turn || turn.status !== "settled") return;
    const result =
      turn.outcome === "completed"
        ? { outcome: "completed" as const }
        : turn.outcome === "cancelled"
          ? { outcome: "cancelled" as const, reason: turn.error?.message ?? "child-cancelled" }
          : {
              outcome: "failed" as const,
              error: turn.error ?? { code: "DELEGATED_CHILD_FAILED", message: "Delegated child failed" },
            };
    await publishAgentCompletion(work, result, parent);
    this.stopWatching(parentSessionId, taskId);
  }

  private stopWatching(parentSessionId: string, taskId: string): void {
    const key = `${parentSessionId}\0${taskId}`;
    const watcher = this.watched.get(key);
    if (!watcher) return;
    if (this.watched.get(key) === watcher) this.watched.delete(key);
    watcher.stop.abort();
  }

  private watchChild(parentSessionId: string, taskId: string, child: StoredRuntimeSession, position: number): void {
    const key = `${parentSessionId}\0${taskId}`;
    if (this.watched.has(key) || this.stopped.signal.aborted) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([this.stopped.signal, stop.signal]);
    const done = child
      .observeJournal(position, signal, (line) => {
        if (
          line.facts.some(
            (entry) =>
              entry.type === "interaction.opened" ||
              entry.type === "interaction.settled" ||
              entry.type === "turn.settled" ||
              entry.type === "session.ended",
          )
        )
          this.schedule(parentSessionId, taskId);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.host.onError?.(error, { parentSessionId, taskId });
      })
      .finally(() => {
        if (this.watched.get(key)?.stop === stop) this.watched.delete(key);
      });
    this.watched.set(key, { stop, done });
  }
}
