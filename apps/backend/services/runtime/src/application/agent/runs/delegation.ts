import { delegatedTaskControls, type DelegationSchedulerPort } from "@repo/agent-runtime";
import { and, eq, ne, or } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessions } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError } from "../../errors.js";
import { getSessionRecord, runtimeSession } from "../../session-runtime.js";
import type { DelegationToolContext } from "../tools/context.js";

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

export function listDelegatedTaskWork(): Promise<Array<{ parentSessionId: string; taskId: string }>> {
  return getDb()
    .select({ parentSessionId: sessionTasks.sessionId, taskId: sessionTasks.id })
    .from(sessionTasks)
    .innerJoin(
      sessionChildSessions,
      and(
        eq(sessionChildSessions.sessionId, sessionTasks.sessionId),
        eq(sessionChildSessions.ownerId, sessionTasks.id),
        eq(sessionChildSessions.ownerType, "task"),
      ),
    )
    .leftJoin(sessions, eq(sessions.id, sessionChildSessions.id))
    .where(or(eq(sessionTasks.status, "running"), and(eq(sessionTasks.status, "ended"), ne(sessions.status, "ended"))));
}

export async function delegatedParent(sessionId: string) {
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
export function createSessionDelegationPort(
  owner: { sessionId: string; turnId: string; attemptEpoch: number },
  scheduler: DelegationSchedulerPort,
  session: ReturnType<typeof runtimeSession>,
  wake: (id: string) => Promise<void>,
) {
  return delegatedTaskControls<DelegationToolContext>(owner, scheduler, session, {
    parentOf: delegatedParent,
    open: runtimeSession,
    wake,
  });
}
