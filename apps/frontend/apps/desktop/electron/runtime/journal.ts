import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  restoreToolSources,
  parseCheckpointState,
  normalizePersistedTurnPluginSnapshot,
  type RuntimeContextCheckpoint,
  type RuntimeContextCheckpointWrite,
  toPersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-runtime";
import type { UIMessage } from "ai";

import type { LocalThread } from "../../contracts/bridge.generated";

const approvalPolicies = new Set(["never", "on-request", "unless-trusted", "granular"]);
const permissionProfiles = new Set([":read-only", ":workspace", ":danger-full-access"]);
const contextUsageCategoryIds = new Set(["system", "tools", "rules", "skills", "mcp", "memory", "conversation"]);

function parseContextUsage(value: unknown): LocalThread["contextUsage"] {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("本地上下文用量格式无效");
  const usage = value as Record<string, unknown>;
  if (
    typeof usage.contextWindow !== "number" ||
    !Number.isFinite(usage.contextWindow) ||
    usage.contextWindow <= 0 ||
    typeof usage.autoCompactAt !== "number" ||
    !Number.isFinite(usage.autoCompactAt) ||
    usage.autoCompactAt <= 0 ||
    typeof usage.usedTokens !== "number" ||
    !Number.isFinite(usage.usedTokens) ||
    usage.usedTokens < 0 ||
    typeof usage.estimated !== "boolean" ||
    typeof usage.compacted !== "boolean" ||
    !Array.isArray(usage.categories)
  ) {
    throw new Error("本地上下文用量格式无效");
  }
  for (const category of usage.categories) {
    if (
      !category ||
      typeof category !== "object" ||
      Array.isArray(category) ||
      typeof category.id !== "string" ||
      !contextUsageCategoryIds.has(category.id) ||
      typeof category.tokens !== "number" ||
      !Number.isFinite(category.tokens) ||
      category.tokens < 0
    ) {
      throw new Error("本地上下文分类用量格式无效");
    }
  }
  return value as LocalThread["contextUsage"];
}

function parseThreadMetadata(value: string): Omit<LocalThread, "messages"> {
  const metadata: unknown = JSON.parse(value);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("本地会话元数据格式无效");
  }
  const record = metadata as Record<string, unknown>;
  if ("approvalMode" in record) {
    throw new Error("本地会话使用已移除的 approvalMode，无法打开");
  }
  if (typeof record.approvalPolicy !== "string" || !approvalPolicies.has(record.approvalPolicy)) {
    throw new Error("本地会话缺少有效的 approvalPolicy");
  }
  if (typeof record.permissionProfile !== "string" || !permissionProfiles.has(record.permissionProfile)) {
    throw new Error("本地会话缺少有效的 permissionProfile");
  }
  return { ...record, contextUsage: parseContextUsage(record.contextUsage) } as Omit<LocalThread, "messages">;
}

/** SQLite rollout store for the local host. Previous Desktop database filenames are intentionally not imported. */
export class LocalJournal {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.db = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (![0, 2, 3].includes(version)) {
      this.db.close();
      throw new Error("本地 runtime 数据版本不兼容，请升级桌面应用");
    }
    if (version === 0) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          metadata TEXT NOT NULL
        );
        CREATE TABLE thread_turns (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          finished_at TEXT,
          error TEXT
        );
        CREATE INDEX thread_turns_thread_created ON thread_turns(thread_id, created_at);
        CREATE TABLE items (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          turn_id TEXT REFERENCES thread_turns(id),
          value TEXT NOT NULL,
          PRIMARY KEY(thread_id, id),
          UNIQUE(thread_id, sequence)
        );
        CREATE TABLE context_checkpoints (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          covered_item_id TEXT NOT NULL,
          state TEXT NOT NULL,
          estimated_tokens INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE turn_plugin_snapshots (
          turn_id TEXT PRIMARY KEY REFERENCES thread_turns(id) ON DELETE CASCADE,
          snapshot_id TEXT NOT NULL,
          snapshot_digest TEXT NOT NULL CHECK(length(snapshot_digest) = 71 AND snapshot_digest GLOB 'sha256:*'),
          value TEXT NOT NULL CHECK(json_valid(value)),
          created_at TEXT NOT NULL
        );
        PRAGMA user_version=2;
        COMMIT;`);
    }
    if (version < 3) {
      this.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE items ADD COLUMN parent_id TEXT;
        ALTER TABLE items ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE threads ADD COLUMN leaf_id TEXT;
        UPDATE items AS i SET parent_id=(SELECT id FROM items WHERE thread_id=i.thread_id AND sequence=i.sequence-1),
          created_at=COALESCE((SELECT created_at FROM thread_turns WHERE id=i.turn_id),
            (SELECT json_extract(metadata,'$.updatedAt') FROM threads WHERE id=i.thread_id));
        UPDATE threads SET leaf_id=(SELECT id FROM items WHERE thread_id=threads.id ORDER BY sequence DESC LIMIT 1);
        PRAGMA user_version=3;
        COMMIT;`);
    }
  }

  list(): LocalThread[] {
    return this.db
      .prepare("SELECT metadata FROM threads ORDER BY json_extract(metadata,'$.updatedAt') DESC")
      .all()
      .map((row) => parseThreadMetadata(String(row.metadata)))
      .map((thread) => ({ ...thread, messages: [] }));
  }

  private path(id: string, leaf: string | null) {
    return this.db
      .prepare(`WITH RECURSIVE path AS (
      SELECT * FROM items WHERE thread_id=$thread AND id=$leaf UNION ALL
      SELECT i.* FROM items i JOIN path p ON i.thread_id=p.thread_id AND i.id=p.parent_id
    ) SELECT id,value FROM path ORDER BY sequence`)
      .all({ thread: id, leaf });
  }

  get(id: string, selectedLeaf?: string): LocalThread {
    const row = this.db.prepare("SELECT metadata,leaf_id FROM threads WHERE id=?").get(id);
    if (!row) throw new Error("本地会话不存在");
    const metadata = parseThreadMetadata(String(row.metadata));
    const messages = this.path(id, selectedLeaf ?? (row.leaf_id as string | null)).map((item) =>
      restoreToolSources(JSON.parse(String(item.value)) as UIMessage),
    );
    return { ...metadata, messages, branches: this.branches(id, messages) };
  }

  private branches(id: string, path: UIMessage[]): NonNullable<LocalThread["branches"]> {
    const rows = this.db
      .prepare(
        "SELECT id,parent_id,created_at,sequence,json_extract(value,'$.role') AS role FROM items WHERE thread_id=? ORDER BY sequence DESC",
      )
      .all(id);
    const leaves = new Map<string, { id: string; sequence: number }>();
    type Candidate = NonNullable<LocalThread["branches"]>[number]["candidates"][number];
    const children = new Map<string | null, Candidate[]>();
    for (const row of rows) {
      const key = String(row.id),
        parent = row.parent_id as string | null;
      const leaf = leaves.get(key) ?? { id: key, sequence: Number(row.sequence) };
      if (parent && leaf.sequence > (leaves.get(parent)?.sequence ?? -1)) leaves.set(parent, leaf);
      const siblings = children.get(parent) ?? [];
      siblings.push({
        message_id: key,
        leaf_message_id: leaf.id,
        role: row.role as UIMessage["role"],
        created_at: String(row.created_at),
      });
      children.set(parent, siblings);
    }
    return path.flatMap((message, index) => {
      const parent = path[index - 1]?.id ?? null;
      const candidates = children.get(parent) ?? [];
      return candidates.length > 1
        ? [{ parent_message_id: parent, selected_message_id: message.id, candidates: candidates.reverse() }]
        : [];
    });
  }

  save(thread: LocalThread, changePath = false): void {
    const { messages, branches: _branches, ...metadata } = thread;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO threads(id,metadata) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata",
        )
        .run(thread.id, JSON.stringify(metadata));
      if (thread.turnId) {
        const terminal = !["running", "waiting"].includes(thread.status);
        this.db
          .prepare(
            `INSERT INTO thread_turns(id,thread_id,status,created_at,finished_at,error)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET status=excluded.status, finished_at=excluded.finished_at, error=excluded.error`,
          )
          .run(
            thread.turnId,
            thread.id,
            thread.status,
            thread.updatedAt,
            terminal ? thread.updatedAt : null,
            thread.error,
          );
      }
      const oldLeaf = this.db.prepare("SELECT leaf_id FROM threads WHERE id=?").get(thread.id)?.leaf_id as
        | string
        | null;
      if (!changePath && oldLeaf && !messages.some((message) => message.id === oldLeaf)) {
        throw new Error("local rollout history is not append-only");
      }
      const insert = this.db.prepare(
        `INSERT INTO items(thread_id,id,sequence,turn_id,value,parent_id,created_at) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(thread_id,id) DO UPDATE SET value=excluded.value WHERE items.parent_id IS excluded.parent_id`,
      );
      let seq = Number(
        this.db.prepare("SELECT COALESCE(MAX(sequence),-1) AS seq FROM items WHERE thread_id=?").get(thread.id)?.seq,
      );
      for (const [index, message] of messages.entries()) {
        if (
          !insert.run(
            thread.id,
            message.id,
            ++seq,
            thread.turnId,
            JSON.stringify(message),
            messages[index - 1]?.id ?? null,
            thread.updatedAt,
          ).changes
        )
          throw new Error("local rollout history is not append-only");
      }
      this.db.prepare("UPDATE threads SET leaf_id=? WHERE id=?").run(messages.at(-1)?.id ?? null, thread.id);
      if (changePath) this.db.prepare("DELETE FROM context_checkpoints WHERE thread_id=?").run(thread.id);
      thread.branches = this.branches(thread.id, messages);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getCheckpoint(threadId: string): RuntimeContextCheckpoint | null {
    const row = this.db
      .prepare("SELECT revision, covered_item_id, state FROM context_checkpoints WHERE thread_id=?")
      .get(threadId);
    if (!row) return null;
    const state = parseCheckpointState(JSON.parse(String(row.state)));
    if (!state) return null;
    return {
      revision: Number(row.revision),
      coveredThroughMessageId: String(row.covered_item_id),
      state,
    };
  }

  saveCheckpoint(threadId: string, checkpoint: RuntimeContextCheckpointWrite): void {
    const now = new Date().toISOString();
    if (checkpoint.expectedRevision == null) {
      this.db
        .prepare(
          `INSERT INTO context_checkpoints(thread_id,revision,covered_item_id,state,estimated_tokens,updated_at)
           VALUES(?,1,?,?,?,?)`,
        )
        .run(
          threadId,
          checkpoint.coveredThroughMessageId,
          JSON.stringify(checkpoint.state),
          checkpoint.estimatedTokens,
          now,
        );
      return;
    }
    const result = this.db
      .prepare(
        `UPDATE context_checkpoints
         SET revision=?, covered_item_id=?, state=?, estimated_tokens=?, updated_at=?
         WHERE thread_id=? AND revision=?`,
      )
      .run(
        checkpoint.expectedRevision + 1,
        checkpoint.coveredThroughMessageId,
        JSON.stringify(checkpoint.state),
        checkpoint.estimatedTokens,
        now,
        threadId,
        checkpoint.expectedRevision,
      );
    if (result.changes !== 1) throw new Error("local context checkpoint revision conflict");
  }

  savePluginSnapshot(turnId: string, snapshot: ResolvedTurnPluginSnapshot): void {
    const persisted = toPersistedTurnPluginSnapshot(snapshot);
    const value = JSON.stringify(persisted);
    const existing = this.db.prepare("SELECT value FROM turn_plugin_snapshots WHERE turn_id=?").get(turnId);
    if (existing) {
      const current = normalizePersistedTurnPluginSnapshot(
        JSON.parse(String(existing.value)) as PersistedTurnPluginSnapshot,
      );
      if (JSON.stringify(current) !== value) throw new Error("local turn plugin snapshot is immutable");
      return;
    }
    this.db
      .prepare(
        `INSERT INTO turn_plugin_snapshots(turn_id,snapshot_id,snapshot_digest,value,created_at)
         VALUES(?,?,?,?,?)`,
      )
      .run(turnId, persisted.snapshotId, persisted.snapshotDigest, value, new Date().toISOString());
  }

  getPluginSnapshot(turnId: string): PersistedTurnPluginSnapshot | null {
    const row = this.db.prepare("SELECT value FROM turn_plugin_snapshots WHERE turn_id=?").get(turnId);
    return row
      ? normalizePersistedTurnPluginSnapshot(JSON.parse(String(row.value)) as PersistedTurnPluginSnapshot)
      : null;
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM threads WHERE id=?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
