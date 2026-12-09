import type { ReadableStreamReadResult } from "node:stream/web";

import { Hono } from "hono";
import { createFactory } from "hono/factory";
import { streamSSE } from "hono/streaming";
import { getRun } from "workflow/api";
import { z } from "zod";

import { imageGenerationInputSchema } from "../../../../workflows/image-generation.js";
import { videoGenerationInputSchema } from "../../../../workflows/video-generation.js";
import { RequestError } from "../../../application/errors.js";
import {
  cancelTask,
  cancelTaskByOwner,
  createTask,
  getTask,
  getTaskWatchSource,
  waitForTaskCompletion,
  type TaskOwner,
} from "../../../application/tasks/service.js";
import { requireCallerService, type WorkerAuthEnv } from "../middleware/worker-auth.js";

export const tasksRoutes = new Hono<WorkerAuthEnv>();
const workerHandler = createFactory<WorkerAuthEnv>().defineHandler;

const taskParamSchema = z.object({ id: z.string().min(1) });
const ownerQuerySchema = z.object({
  owner_service: z.string().min(1).max(40),
  owner_ref: z.string().min(1).max(80),
});

function verifiedOwner(
  c: Parameters<typeof requireCallerService>[0],
  query: z.infer<typeof ownerQuerySchema>,
): TaskOwner {
  const caller = requireCallerService(c);
  if (query.owner_service !== caller) {
    throw new RequestError("owner_service must match X-Caller-Service");
  }
  return { service: query.owner_service, ref: query.owner_ref };
}

const createTaskEnvelope = {
  owner_service: z.string().min(1).max(40),
  owner_ref: z.string().min(1).max(80),
};

const createTaskSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("image-generation"), payload: imageGenerationInputSchema, ...createTaskEnvelope }),
  z.object({ type: z.literal("video-generation"), payload: videoGenerationInputSchema, ...createTaskEnvelope }),
]);

function terminal(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

async function taskWatchFrame(id: string, owner: TaskOwner) {
  const source = await getTaskWatchSource(id, owner);
  return {
    source,
    frame: {
      task: source.task,
    },
  };
}

tasksRoutes.post(
  "/",
  workerHandler({ json: createTaskSchema })(async (c, { json: body }) => {
    const caller = requireCallerService(c);
    if (body.owner_service !== caller) {
      throw new RequestError("owner_service must match X-Caller-Service");
    }
    const task = await createTask({
      type: body.type,
      ownerService: body.owner_service,
      ownerRef: body.owner_ref,
      payload: body.payload,
    });
    return c.json(task, 201);
  }),
);

tasksRoutes.post(
  "/cancel-by-owner",
  workerHandler({ json: z.object({ ...createTaskEnvelope, type: z.string().min(1).max(64) }) })(
    async (c, { json: body }) => {
      const caller = requireCallerService(c);
      if (body.owner_service !== caller) throw new RequestError("owner_service must match X-Caller-Service");
      return c.json(await cancelTaskByOwner(caller, body.owner_ref, body.type));
    },
  ),
);

tasksRoutes.get(
  "/:id/stream",
  workerHandler({ param: taskParamSchema, query: ownerQuerySchema })(async (c, { param, query }) => {
    const { id } = param;
    const owner = verifiedOwner(c, query);
    const initial = await taskWatchFrame(id, owner);
    return streamSSE(
      c,
      async (stream) => {
        let current = initial;
        await stream.writeSSE({ event: "snapshot", data: JSON.stringify(current.frame) });
        if (terminal(current.frame.task.status) || !current.source.workflowRunId) {
          return;
        }

        const workflowRunId = current.source.workflowRunId;
        const run = getRun(workflowRunId);
        const reader = run.getReadable({ startIndex: -1 }).getReader();
        const completion = waitForTaskCompletion(id, workflowRunId).then(() => ({ type: "completion" }) as const);
        let pendingRead: Promise<{ type: "stream"; item: ReadableStreamReadResult<unknown> }> | null = null;
        stream.onAbort(() => reader.cancel());
        while (!stream.aborted) {
          pendingRead ??= reader.read().then((item) => ({ type: "stream" as const, item }));
          const event = await Promise.race([pendingRead, completion]);
          if (event.type === "completion") {
            await reader.cancel();
            if (stream.aborted) {
              return;
            }
            current = await taskWatchFrame(id, owner);
            await stream.writeSSE({ event: "snapshot", data: JSON.stringify(current.frame) });
            return;
          }
          pendingRead = null;
          if (event.item.done) {
            break;
          }
          const next = await taskWatchFrame(id, owner);
          if (
            next.frame.task.updatedAt !== current.frame.task.updatedAt ||
            next.frame.task.status !== current.frame.task.status
          ) {
            current = next;
            await stream.writeSSE({ event: "snapshot", data: JSON.stringify(current.frame) });
          }
          if (terminal(current.frame.task.status)) {
            return;
          }
        }
        if (stream.aborted) {
          return;
        }
        await completion;
        current = await taskWatchFrame(id, owner);
        await stream.writeSSE({ event: "snapshot", data: JSON.stringify(current.frame) });
      },
      async (error) => {
        console.error("[runtime-worker] task status stream failed", { taskId: id, error });
      },
    );
  }),
);

tasksRoutes.get(
  "/:id",
  workerHandler({ param: taskParamSchema, query: ownerQuerySchema })(async (c, { param, query }) => {
    const task = await getTask(param.id, verifiedOwner(c, query));
    return c.json(task);
  }),
);

tasksRoutes.post(
  "/:id/cancel",
  workerHandler({ param: taskParamSchema, query: ownerQuerySchema })(async (c, { param, query }) => {
    const task = await cancelTask(param.id, verifiedOwner(c, query));
    return c.json(task);
  }),
);
