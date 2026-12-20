import {
  canonicalDigest,
  delegatedPublicationIds,
  importedSessionHistory,
  importSessionFork,
  isSessionForkImport,
  StoredRuntimeSession,
} from "@repo/runtime-core";

import { sessionFileIdFromUrl } from "../../application/agent/context/file-parts.js";
import { ConflictError, NotFoundError } from "../../application/errors.js";
import { getSql } from "./index.js";
import { forkSessionFileRows } from "./session-files.js";
import { lockSessionSettings, PostgresRuntimeSessionJournal } from "./session-journal.js";

export async function forkSession(sourceId: string, messageId: string, requestId: string) {
  const id = canonicalDigest(["session-fork", sourceId, requestId]).slice(0, 32);
  const result = { id, source_session_id: sourceId, source_message_id: messageId };
  return getSql().begin(async (sql) => {
    // Turn admission and every file writer lock this row. Serialize snapshot
    // selection with both and resolve retries before checking mutable state.
    const source = await lockSessionSettings(sql, sourceId);
    if (!source) throw new NotFoundError("源会话不存在");
    const journal = new PostgresRuntimeSessionJournal(sql);
    const [existing] = await sql`SELECT id FROM sessions WHERE id=${id}`;
    if (existing) {
      const { view } = await journal.load(id, 1);
      const last = Object.values(view.deliveries).find(isSessionForkImport)?.history?.at(-1);
      if (last?.id !== messageId || last.role !== "assistant") {
        throw new ConflictError("分支请求标识已用于其他起点");
      }
      return result;
    }
    const { view } = await journal.load(sourceId);
    if (Object.values(view.turns).some((turn) => turn.status === "running")) {
      throw new ConflictError("请先停止当前生成，再创建分支");
    }
    const [busy] = await sql`SELECT 1 FROM session_turn_sandbox_executions
      WHERE session_id=${sourceId} AND state <> 'released' LIMIT 1`;
    if (busy) throw new ConflictError("工作区正在保存，请稍后再创建分支", "workspace_busy");
    await journal.createSession({ sessionId: id, settings: source.settings });
    const files = await forkSessionFileRows(sql, sourceId, id, delegatedPublicationIds(view, messageId));
    function publication(fileId: string) {
      const file = files.get(fileId);
      if (!file) throw new ConflictError("分支文件快照不完整");
      return file;
    }
    const history = importedSessionHistory(view, sourceId, {
      through: messageId,
      publication,
      attachmentRef({ ref, url }) {
        const fileId = ref ?? (url && sessionFileIdFromUrl(url, sourceId));
        return fileId ? publication(fileId).file_id : undefined;
      },
    });
    if (!history.length) throw new NotFoundError("分支起点不存在于此会话");
    if (history.at(-1)?.role !== "assistant") throw new ConflictError("请从已完成的回复创建分支");
    await importSessionFork(new StoredRuntimeSession(id, journal), history, { id: "conversation-user", type: "user" });
    return result;
  });
}
