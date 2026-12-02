import { randomBytes } from "node:crypto";

import { ConflictError, NotFoundError } from "./errors.js";
import {
  getSessionRow,
  hasUnfinishedThreadTurn,
  listMessages,
  publishThreadFork,
  releaseThreadForkReservation,
  reserveThreadFork,
  type Message,
} from "./thread-journal.js";

export function selectForkMessages(history: Message[], messageId: string): Message[] {
  const boundary = history.findIndex((message) => message.id === messageId);
  if (boundary < 0) throw new NotFoundError("分支起点不存在于此会话");
  const last = history[boundary];
  if (last.role !== "assistant" || last.status === "streaming") throw new ConflictError("请等待该轮回复完成后创建分支");
  return history.slice(0, boundary + 1);
}

export const threadForkDependencies = {
  getSessionRow,
  listMessages,
  hasActiveRun: hasUnfinishedThreadTurn,
  reserve: reserveThreadFork,
  publish: publishThreadFork,
  release: releaseThreadForkReservation,
};

export async function forkThread(sourceId: string, messageId: string, deps = threadForkDependencies) {
  const source = await deps.getSessionRow(sourceId);
  if (await deps.hasActiveRun(sourceId)) throw new ConflictError("请先停止当前生成，再创建分支");
  const history = selectForkMessages(await deps.listMessages(sourceId), messageId);
  const id = randomBytes(16).toString("hex");
  const now = new Date();
  await deps.reserve(id, now);
  try {
    await deps.publish(source, id, now, history);
    return { id, source_session_id: sourceId, source_message_id: messageId };
  } catch (error) {
    // Failure leaves the durable intent for the relay; source data is untouched.
    await deps.release(id, now).catch(() => {});
    throw error;
  }
}
