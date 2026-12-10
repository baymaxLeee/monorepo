import { delegatedTaskChildSessionId, projectDelegatedTaskStreamFrame } from "@repo/agent-runtime";
import { and, eq, ne, or } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessions } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError, RequestError } from "../../errors.js";
import { getSessionRecord, runtimeSession } from "../../session-runtime.js";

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

export async function delegatedTaskStream(
  rootSessionId: string,
  taskId: string,
  options: { parentSessionId?: string; cursor?: number } = {},
  requestSignal?: AbortSignal,
): Promise<Response> {
  const parentSessionId = options.parentSessionId ?? rootSessionId;
  if (parentSessionId !== rootSessionId && (await delegationRootSessionId(parentSessionId)) !== rootSessionId)
    throw new NotFoundError("delegated task parent is outside this Session tree");
  const parent = (await runtimeSession(parentSessionId).load()).view;
  const childSessionId = delegatedTaskChildSessionId(parent, taskId);
  if (!childSessionId) throw new NotFoundError("delegated task not found");
  await getSessionRecord(childSessionId);
  const child = runtimeSession(childSessionId);
  const initial = await child.load();
  if (options.cursor !== undefined && options.cursor > initial.position)
    throw new RequestError("delegated task stream cursor is ahead of the child journal");
  const stop = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, stop.signal]) : stop.signal;
  const encoder = new TextEncoder();
  const encode = (projection: Awaited<ReturnType<typeof child.load>>) => {
    const frame = projectDelegatedTaskStreamFrame(childSessionId, projection);
    return encoder.encode(`id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.cursor === undefined || options.cursor < initial.position) controller.enqueue(encode(initial));
      let publication = Promise.resolve();
      void child
        .observeJournal(initial.position, signal, () => {
          publication = publication.then(async () => {
            const projection = await child.load();
            if (!signal.aborted) controller.enqueue(encode(projection));
          });
        })
        .then(() => publication)
        .then(() => {
          if (!signal.aborted) controller.close();
        })
        .catch((error) => {
          if (!signal.aborted) controller.error(error);
        });
    },
    cancel(reason) {
      stop.abort(reason);
    },
  });
  return new Response(body, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
    },
  });
}
