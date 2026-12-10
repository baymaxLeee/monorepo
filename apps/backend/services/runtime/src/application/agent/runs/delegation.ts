import { projectDelegatedTaskStreamFrame, type ChildSessionRow, type SessionView } from "@repo/agent-runtime";
import { and, eq, ne, or } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionChildSessions, sessionTasks, sessions } from "../../../infrastructure/persistence/schema.js";
import { NotFoundError } from "../../errors.js";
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

/** One client connection observes the root's durable child ownership, with a cursor per source journal. */
export async function delegatedTreeStream(rootSessionId: string, requestSignal?: AbortSignal): Promise<Response> {
  const root = await findStoredChild(rootSessionId);
  if (!root) throw new NotFoundError("session not found");
  const initial = await root.load();
  const stop = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, stop.signal]) : stop.signal;
  const encoder = new TextEncoder();
  const watchers = new Set<Promise<void>>();
  const observed = new Set([rootSessionId]);
  let observeRoot: Promise<void>;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (cause: unknown) => {
        if (signal.aborted) return;
        controller.error(cause);
        stop.abort(cause);
      };

      const discover = (parentSessionId: string, view: SessionView) => {
        for (const child of Object.values(view.childSessions)) {
          if (!("taskId" in child.owner) || observed.has(child.sessionId)) continue;
          observed.add(child.sessionId);
          const watching = followChild(parentSessionId, child.owner.taskId, child)
            .catch(fail)
            .finally(() => watchers.delete(watching));
          watchers.add(watching);
        }
      };

      async function followChild(parentSessionId: string, taskId: string, child: ChildSessionRow) {
        const stored = await findStoredChild(child.sessionId);
        const session = stored ?? runtimeSession(child.sessionId);
        let projection = stored ? await stored.load() : null;
        const publish = () => {
          signal.throwIfAborted();
          const frame = projectDelegatedTaskStreamFrame(child.sessionId, projection);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                taskId,
                ...(parentSessionId === rootSessionId ? {} : { parentSessionId }),
                name: child.name,
                frame,
              })}\n\n`,
            ),
          );
          if (projection) discover(child.sessionId, projection.view);
          return frame.status;
        };
        if (publish() === "ended") return;
        let cursor = projection?.position ?? 0;
        for await (const _line of session.streamJournal(cursor, signal)) {
          projection = await session.load();
          if (projection.position <= cursor) continue;
          cursor = projection.position;
          if (publish() === "ended") break;
        }
      }

      observeRoot = (async () => {
        try {
          signal.throwIfAborted();
          discover(rootSessionId, initial.view);
          for await (const _line of root.streamJournal(initial.position, signal)) {
            const { view } = await root.load();
            signal.throwIfAborted();
            discover(rootSessionId, view);
          }
        } catch (cause) {
          fail(cause);
        } finally {
          const cancelled = stop.signal.aborted;
          stop.abort();
          await Promise.all(watchers);
          if (!cancelled) controller.close();
        }
      })();
    },
    async cancel(reason) {
      stop.abort(reason);
      await observeRoot;
    },
  });
  return new Response(body, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      "Content-Type": "text/event-stream; charset=utf-8",
    },
  });
}
