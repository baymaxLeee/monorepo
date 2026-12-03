import { readDelegatedTaskTrace, delegatedTaskControls, type DelegationSchedulerPort } from "@repo/agent-runtime";
import { and, eq, ne, or } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessions } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError } from "../../errors.js";
import { getSessionRecord, runtimeSession } from "../../session-runtime.js";
import type { DelegationToolContext } from "../tools/context.js";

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

export async function delegationRootSessionId(sessionId: string): Promise<string> {
  const visited = new Set<string>();
  while (!visited.has(sessionId)) {
    visited.add(sessionId);
    const parent = await delegatedParent(sessionId);
    if (!parent) return sessionId;
    sessionId = parent.sessionId;
  }
  throw new Error("Cyclic delegated Session ownership");
}

export async function delegatedTaskTrace(parentSessionId: string, taskId: string) {
  const parent = (await runtimeSession(parentSessionId).load()).view;
  const trace = await readDelegatedTaskTrace(parent, taskId, async (id) => {
    try {
      await getSessionRecord(id);
      return (await runtimeSession(id).load()).view;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  });
  if (!trace) throw new NotFoundError("delegated task not found");
  return trace;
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
