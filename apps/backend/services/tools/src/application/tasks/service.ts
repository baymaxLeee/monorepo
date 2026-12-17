import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { ConflictError, NotFoundError, RequestError } from "../errors.js";
import { createCleanup } from "./cleanup.js";
import type { TaskTypeDefinition, TaskSnapshot, WorkflowReference } from "./types.js";

export type TaskRow = Omit<TaskSnapshot, "status" | "createdAt" | "updatedAt" | "finishedAt"> & {
  status: string;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
  workflowRunId: string | null;
  payload: unknown;
  cleanupPending: boolean;
};
export type TaskCleanup = Pick<TaskRow, "id" | "type" | "progress" | "payload" | "workflowRunId">;
export type TaskOutcome =
  | { status: "completed"; result: unknown }
  | { status: "failed"; error: string }
  | { status: "cancelled" };
export interface TaskStore {
  insert(input: CreateTaskInput & { id: string; status: "queued" | "cancelled" }): Promise<{ id: string } | undefined>;
  findByOwner(service: string, ref: string): Promise<TaskRow | undefined>;
  findById(id: string): Promise<TaskRow | undefined>;
  pending(): Promise<TaskRow[]>;
  link(id: string, runId: string): Promise<boolean>;
  rejectUnclaimed(id: string, error: string): Promise<void>;
  finish(id: string, outcome: TaskOutcome): Promise<void>;
  pendingCleanup(): Promise<{ id: string }[]>;
  cleanup(id: string, release: (row: TaskCleanup) => Promise<void>): Promise<void>;
}
export interface TaskWorkflow {
  start(
    workflow: WorkflowReference,
    payload: unknown,
    id: string,
  ): Promise<{ runId: string; cancel(): Promise<unknown> }>;
  result(runId: string): Promise<unknown>;
  isCancelled(error: unknown): boolean;
  cancelActive(runId: string): Promise<void>;
}
export type TaskLookup = (type: string) => TaskTypeDefinition | undefined;

export interface TaskOwner {
  service: string;
  ref?: string;
}

export interface CreateTaskInput {
  type: string;
  ownerService: string;
  ownerRef: string;
  payload: unknown;
}

function newTaskId(): string {
  return randomBytes(16).toString("hex");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  try {
    return JSON.stringify(error) ?? "workflow start failed";
  } catch {
    return `workflow start failed with ${typeof error}`;
  }
}

function toSnapshot(row: TaskRow): TaskSnapshot {
  return {
    id: row.id,
    type: row.type,
    status: row.status as TaskSnapshot["status"],
    ownerService: row.ownerService,
    ownerRef: row.ownerRef,
    result: row.result ?? null,
    progress: row.progress
      ? {
          done: row.progress.done,
          total: row.progress.total,
          ...(row.progress.text !== undefined && { text: row.progress.text }),
        }
      : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

function assertTaskOwner(row: TaskRow, owner: TaskOwner): void {
  if (row.ownerService !== owner.service || (owner.ref !== undefined && row.ownerRef !== owner.ref)) {
    throw new NotFoundError(`task ${row.id} not found`);
  }
}

export type TaskService = ReturnType<typeof createTaskService>;

export function createTaskService(store: TaskStore, workflow: TaskWorkflow, getTaskType: TaskLookup) {
  const { cleanupCancelledTask, reconcileTaskCleanup } = createCleanup(store, workflow, getTaskType);
  async function settleTaskCompletion(taskId: string, workflowRunId: string) {
    let result: unknown;
    try {
      result = await workflow.result(workflowRunId);
    } catch (error) {
      return store.finish(
        taskId,
        workflow.isCancelled(error)
          ? { status: "cancelled" }
          : { status: "failed", error: errorMessage(error).slice(0, 2000) },
      );
    }
    return store.finish(taskId, { status: "completed", result });
  }

  const completionWatchers = new Map<string, Promise<void>>();

  function waitForTaskCompletion(taskId: string, workflowRunId: string): Promise<void> {
    const existing = completionWatchers.get(workflowRunId);
    if (existing) return existing;
    const watcher = settleTaskCompletion(taskId, workflowRunId).finally(() => {
      completionWatchers.delete(workflowRunId);
    });
    completionWatchers.set(workflowRunId, watcher);
    return watcher;
  }

  function watchCompletion(taskId: string, workflowRunId: string): void {
    void waitForTaskCompletion(taskId, workflowRunId).catch((error: unknown) => {
      console.error("[tools-server] task completion watcher failed", { taskId, workflowRunId, error });
    });
  }

  async function createTask(input: CreateTaskInput): Promise<TaskSnapshot> {
    const taskType = getTaskType(input.type);
    if (!taskType) {
      throw new RequestError(`unknown task type: ${input.type}`);
    }
    const parsed = taskType.inputSchema.safeParse(input.payload);
    if (!parsed.success) {
      throw new RequestError("invalid task payload", { issues: parsed.error.issues });
    }

    const inserted = await store.insert({ ...input, id: newTaskId(), status: "queued", payload: parsed.data });
    if (!inserted) {
      const existing = await store.findByOwner(input.ownerService, input.ownerRef);
      if (!existing || existing.type !== input.type)
        throw new ConflictError("task owner already belongs to another task type");
      if (existing.status !== "cancelled" && !isDeepStrictEqual(existing.payload, parsed.data))
        throw new ConflictError("task owner was already used with a different payload");
      return toSnapshot(existing);
    }
    const { id } = inserted;
    await dispatchTask(id);

    const row = await store.findById(id);
    if (!row) {
      throw new NotFoundError(`task ${id} not found after creation`);
    }
    if (row.status === "cancelled") {
      await cleanupCancelledTask(id).catch((error) =>
        console.error("[tools-server] cleanup will retry", { taskId: id, error }),
      );
    }
    return toSnapshot(row);
  }

  async function dispatchTask(id: string): Promise<void> {
    const row = await store.findById(id);
    if (!row || !["queued", "running"].includes(row.status)) return;
    if (row.workflowRunId) {
      watchCompletion(row.id, row.workflowRunId);
      return;
    }
    const definition = getTaskType(row.type);
    const parsed = definition?.inputSchema.safeParse(row.payload);
    if (!definition || !parsed?.success) {
      await store.rejectUnclaimed(
        id,
        definition ? "persisted task payload is invalid" : `unknown persisted task type: ${row.type}`,
      );
      return;
    }

    let run: Awaited<ReturnType<TaskWorkflow["start"]>>;
    try {
      run = await workflow.start(definition.workflow, parsed.data, id);
    } catch (error) {
      // start() can fail after the World accepted the run. Keep the durable
      // admission queued: a candidate run must claim this task before any side
      // effect, and recovery may safely start another candidate if necessary.
      console.error("[tools-server] workflow dispatch will retry", { taskId: id, error });
      return;
    }

    if (await store.link(id, run.runId)) {
      watchCompletion(id, run.runId);
      return;
    }

    const current = await store.findById(id);
    if (current?.workflowRunId === run.runId) {
      watchCompletion(id, run.runId);
      return;
    }
    // Another candidate claimed the task, or cancellation won while start was
    // in flight. This run cannot pass claimTaskStep, but cancelling it releases
    // World resources sooner.
    await run.cancel().catch(() => undefined);
    if (current?.workflowRunId) watchCompletion(id, current.workflowRunId);
  }

  async function getTaskWatchSource(
    id: string,
    owner: TaskOwner,
  ): Promise<{ task: TaskSnapshot; workflowRunId: string | null }> {
    const row = await store.findById(id);
    if (!row) {
      throw new NotFoundError(`task ${id} not found`);
    }
    assertTaskOwner(row, owner);
    return {
      task: toSnapshot(row),
      workflowRunId: row.workflowRunId,
    };
  }

  async function cancelTask(id: string, owner: TaskOwner): Promise<TaskSnapshot> {
    const row = await store.findById(id);
    if (!row) throw new NotFoundError(`task ${id} not found`);
    assertTaskOwner(row, owner);
    if (row.status === "completed" || row.status === "failed") return toSnapshot(row);
    await store.finish(id, { status: "cancelled" });
    await cleanupCancelledTask(id).catch((error) =>
      console.error("[tools-server] cancellation cleanup will retry", { taskId: id, error }),
    );
    const current = await store.findById(id);
    if (!current) throw new NotFoundError(`task ${id} not found after cancellation`);
    return toSnapshot(current);
  }

  async function cancelTaskByOwner(ownerService: string, ownerRef: string, type: string): Promise<TaskSnapshot> {
    await store.insert({ id: newTaskId(), type, status: "cancelled", ownerService, ownerRef, payload: {} });
    const row = await store.findByOwner(ownerService, ownerRef);
    if (!row) throw new NotFoundError("task owner not found");
    // A tombstone has no workflow or provider work to clean up.
    if (row.status === "cancelled" && !row.workflowRunId && !row.cleanupPending) return toSnapshot(row);
    return cancelTask(row.id, { service: ownerService, ref: ownerRef });
  }

  async function reconcilePendingTasks(): Promise<void> {
    const rows = await store.pending();
    for (const row of rows) {
      if (row.workflowRunId) {
        watchCompletion(row.id, row.workflowRunId);
      } else {
        await dispatchTask(row.id);
      }
    }
  }

  return {
    createTask,
    getTaskWatchSource,
    cancelTaskByOwner,
    waitForTaskCompletion,
    reconcilePendingTasks,
    reconcileTaskCleanup,
  };
}
