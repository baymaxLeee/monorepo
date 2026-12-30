import { projectDelegatedTaskStreamFrame, type ChildSessionRow, type SessionView } from "@repo/runtime-core";
import { and, eq, ne, or } from "drizzle-orm";

import { NotFoundError } from "../../application/errors.js";
import { isCanvasSession } from "../../application/product.js";
import { getDb } from "./index.js";
import { sessionChildSessions, sessionTasks, sessions } from "./schema.js";
import { findStoredChild, listProviderSettings, runtimeSession } from "./sessions.js";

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
        const providers = new Map<number, string>();
        const publish = async () => {
          signal.throwIfAborted();
          // Revisions belong to the child. Load once per settings change, including
          // when a subscription starts before the child store has been created.
          if (projection && !providers.has(projection.currentSettingsRevision)) {
            const settings = await listProviderSettings(child.sessionId);
            signal.throwIfAborted();
            for (const row of settings) providers.set(Number(row.revision), row.providerId);
          }
          const frame = projectDelegatedTaskStreamFrame(child.sessionId, projection, (revision) =>
            providers.get(revision),
          );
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
          return projection?.view.session.status;
        };
        if ((await publish()) === "ended") return;
        let cursor = projection?.position ?? 0;
        for await (const _line of session.streamJournal(cursor, signal)) {
          projection = await session.load();
          if (projection.position <= cursor) continue;
          cursor = projection.position;
          if ((await publish()) === "ended") break;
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

// Recover authority from the delivery that started this work. The canvas creator
// and the latest speaker may both be different from this turn's principal.
export async function canvasTurnActor(root: string, sessionId: string, turnId: string) {
  if (!isCanvasSession(root)) return undefined;
  while (sessionId !== root) {
    const parent = await delegatedParent(sessionId);
    if (!parent) throw new Error("Missing delegation owner");
    const { view } = await runtimeSession(parent.sessionId).load();
    const task = view.tasks[parent.taskId];
    let owner = task && view.calls[task.startedBy.callId]?.owner;
    while (owner && "callId" in owner) owner = view.calls[owner.callId]?.owner;
    const source = owner && "modelRunId" in owner ? view.modelRuns[owner.modelRunId]?.owner : owner;
    if (!source || !("turnId" in source)) throw new Error("Missing delegation turn");
    turnId = source.turnId;
    sessionId = parent.sessionId;
  }
  const { view } = await runtimeSession(root).load();
  const cause = view.turns[turnId]?.cause;
  const actor = cause && "deliveryId" in cause ? view.deliveries[cause.deliveryId]?.principal : undefined;
  if (actor?.type !== "user" || !actor.id) throw new Error("Missing canvas turn principal");
  return actor.id;
}
