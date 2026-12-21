import { randomUUID } from "node:crypto";

import { MemoryDocumentConflictError, type MemoryContext, type MemoryDocumentBackend } from "@repo/agent-product";

import type { LocalJournal } from "./journal";

export interface LocalMemory extends MemoryDocumentBackend {
  recall(): MemoryContext;
}

export function localMemory(
  journal: LocalJournal,
  session: { id: string; workspace: string },
): LocalMemory | undefined {
  if (!session.workspace || journal.delegatedParent(session.id)) return;
  const { db } = journal;
  const workspace = session.workspace;
  return {
    recall() {
      const rows = db
        .prepare(
          "SELECT slot,CASE WHEN slot='personal' THEN content END AS personal FROM host_memory_documents WHERE workspace=? ORDER BY updated_at DESC,slot",
        )
        .all(workspace);
      const topics: string[] = [];
      let personal: string | null = null;
      for (const row of rows) {
        if (row.personal !== null) personal = String(row.personal);
        else topics.push(String(row.slot));
      }
      return { personal, topics };
    },
    async read({ key, signal }) {
      signal.throwIfAborted();
      const row = db
        .prepare("SELECT content,version FROM host_memory_documents WHERE workspace=? AND slot=?")
        .get(workspace, key);
      return row ? { content: String(row.content), version: String(row.version) } : null;
    },
    async write({ key, signal, expectedVersion, content }) {
      signal.throwIfAborted();
      const version = randomUUID();
      const result =
        content === null
          ? db
              .prepare("DELETE FROM host_memory_documents WHERE workspace=? AND slot=? AND version=?")
              .run(workspace, key, expectedVersion)
          : expectedVersion === null
            ? db
                .prepare(
                  "INSERT INTO host_memory_documents(workspace,slot,version,content,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(workspace,slot) DO NOTHING",
                )
                .run(workspace, key, version, content, Date.now())
            : db
                .prepare(
                  "UPDATE host_memory_documents SET version=?,content=?,updated_at=? WHERE workspace=? AND slot=? AND version=?",
                )
                .run(version, content, Date.now(), workspace, key, expectedVersion);
      if (result.changes !== 1) throw new MemoryDocumentConflictError(key);
    },
  };
}
