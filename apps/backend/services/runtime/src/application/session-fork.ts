import { randomBytes } from "node:crypto";

import { isRunActive } from "./agent/runs/physical.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { forkSessionFromHistory, getSessionRecord, listMessages, type Message } from "./session-runtime.js";

export function selectForkMessages(history: Message[], messageId: string): Message[] {
  const boundary = history.findIndex((message) => message.id === messageId);
  if (boundary < 0) throw new NotFoundError("分支起点不存在于此会话");
  const last = history[boundary];
  if (last.role !== "assistant" || last.status === "streaming") {
    throw new ConflictError("请等待该轮回复完成后创建分支");
  }
  return history.slice(0, boundary + 1);
}

export const sessionForkDependencies = {
  getSession: getSessionRecord,
  listMessages,
  hasActiveRun: isRunActive,
  publish: forkSessionFromHistory,
};

export async function forkSession(sourceId: string, messageId: string, deps = sessionForkDependencies) {
  const source = await deps.getSession(sourceId);
  if (await deps.hasActiveRun(sourceId)) throw new ConflictError("请先停止当前生成，再创建分支");
  const history = selectForkMessages(await deps.listMessages(sourceId), messageId);
  const id = randomBytes(16).toString("hex");
  await deps.publish(source, id, history);
  return { id, source_session_id: sourceId, source_message_id: messageId };
}
