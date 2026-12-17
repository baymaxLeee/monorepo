import type { TaskSnapshot, TaskTypeDefinition, WorkflowReference } from "./types.js";

export interface CreateTaskInput {
  type: string;
  ownerService: string;
  ownerRef: string;
  payload: unknown;
}

export type TaskRow = Omit<TaskSnapshot, "status" | "createdAt" | "updatedAt" | "finishedAt"> & {
  status: string;
  payload: unknown;
  workflowRunId: string | null;
  cleanupPending: boolean;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
};
export type TaskCleanup = Pick<TaskRow, "id" | "type" | "progress" | "payload" | "workflowRunId">;
export type Outcome =
  | { status: "completed"; result: unknown }
  | { status: "failed"; error: unknown }
  | { status: "cancelled" };
export type TaskDefinitions = (name: string) => TaskTypeDefinition | undefined;

export interface TaskWorkflows {
  start(
    reference: WorkflowReference,
    payload: unknown,
    id: string,
  ): Promise<{ runId: string; cancel(): Promise<unknown> }>;
  outcome(runId: string, signal: AbortSignal): Promise<Outcome | undefined>;
  cancel(runId: string): Promise<void>;
}

export interface TaskStore {
  findById(id: string): Promise<TaskRow | undefined>;
  findByOwner(service: string, ref: string): Promise<TaskRow | undefined>;
  admit(input: CreateTaskInput & { id: string; status: "queued" | "cancelled" }): Promise<{ id: string } | undefined>;
  link(id: string, runId: string): Promise<boolean>;
  failUnbound(id: string, message: string): Promise<void>;
  finish(id: string, runId: string, result: Outcome): Promise<void>;
  cancel(id: string): Promise<void>;
  requestCleanup(id: string): Promise<void>;
  pending(): Promise<TaskRow[]>;
  pendingCleanup(): Promise<{ id: string }[]>;
  withCleanupLock(id: string, work: (row: TaskCleanup) => Promise<void>): Promise<void>;
}
