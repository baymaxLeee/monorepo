import { delegatedTaskChildSessionId, projectDelegatedTaskStreamFrame } from "@repo/agent-runtime";
import { and, eq, ne, or } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessions } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError, RequestError } from "../../errors.js";
import { findStoredChild, runtimeSession } from "../../session-runtime.js";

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
  const stored = await findStoredChild(childSessionId);
  const child = stored ?? runtimeSession(childSessionId);
  const initial = stored ? await stored.load() : null;
  const position = initial?.position ?? 0;
  if (options.cursor !== undefined && options.cursor > position)
    throw new RequestError("delegated task stream cursor is ahead of the child journal");
  const stop = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, stop.signal]) : stop.signal;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const publish = (frame: ReturnType<typeof projectDelegatedTaskStreamFrame>) =>
        controller.enqueue(encoder.encode(`id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`));
      const first = projectDelegatedTaskStreamFrame(childSessionId, initial);
      if (options.cursor === undefined || options.cursor < position) publish(first);
      try {
        if (first.status !== "ended") {
          for await (const _line of child.streamJournal(position, signal)) {
            const projection = await child.load();
            if (signal.aborted) break;
            const frame = projectDelegatedTaskStreamFrame(childSessionId, projection);
            publish(frame);
            if (frame.status === "ended") break;
          }
        }
        if (!stop.signal.aborted) controller.close();
      } catch (error) {
        if (!stop.signal.aborted) controller.error(error);
      }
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
