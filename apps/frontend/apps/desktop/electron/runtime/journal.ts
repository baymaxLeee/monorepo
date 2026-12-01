import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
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

function readJournalMessage(item: Record<string, unknown>): UIMessage {
  const message = JSON.parse(String(item.value)) as UIMessage;
  if (
    message.role !== "assistant" ||
    typeof item.turn_id !== "string" ||
    typeof item.started_at !== "string" ||
    typeof item.provider_id !== "string" ||
    typeof item.model !== "string"
  )
    return message;
  return {
    ...message,
    metadata: {
      ...(message.metadata && typeof message.metadata === "object" ? message.metadata : {}),
      runId: item.turn_id,
      providerId: item.provider_id,
      model: item.model,
      status: localMessageStatus(String(item.status)),
      historyRevision: 0,
      ...(typeof item.completed_at === "string" && { startedAt: item.started_at, completedAt: item.completed_at }),
      ...(typeof item.duration_ms === "number" && { durationMs: item.duration_ms }),
    },
  };
}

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
    if (![0, 2, 3, 4, 5, 6, 7].includes(version)) {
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
    if (version < 4) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS turn_models (
          turn_id TEXT PRIMARY KEY REFERENCES thread_turns(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL, model TEXT NOT NULL
        );
        ALTER TABLE thread_turns RENAME COLUMN created_at TO started_at;
        ALTER TABLE thread_turns RENAME COLUMN finished_at TO completed_at;
        DROP INDEX thread_turns_thread_created;
        UPDATE items SET value=json_remove(value,'$.metadata.startedAt','$.metadata.finishedAt')
          WHERE turn_id IS NOT NULL AND
            (json_type(value,'$.metadata.startedAt') IS NOT NULL OR json_type(value,'$.metadata.finishedAt') IS NOT NULL);
        UPDATE items SET value=json_remove(json_set(value,'$.metadata.completedAt',
          json_extract(value,'$.metadata.finishedAt')),'$.metadata.finishedAt')
          WHERE turn_id IS NULL AND json_type(value,'$.metadata.finishedAt')='text';
        UPDATE items SET value=json_remove(value,'$.metadata.startedAt','$.metadata.finishedAt')
          WHERE turn_id IS NULL AND json_type(value,'$.metadata.finishedAt')='null';
        PRAGMA user_version=4;
        COMMIT;`);
    }
    if (version < 5) {
      this.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE thread_turns ADD COLUMN duration_ms INTEGER CHECK (duration_ms >= 0);
        UPDATE thread_turns
          SET duration_ms=max(0, round((julianday(completed_at) - julianday(started_at)) * 86400000))
          WHERE completed_at IS NOT NULL;
        UPDATE items SET value=json_set(value,'$.metadata.durationMs',cast(max(0, round((
          julianday(json_extract(value,'$.metadata.completedAt')) -
          julianday(json_extract(value,'$.metadata.startedAt'))) * 86400000)) as integer))
          WHERE turn_id IS NULL AND json_type(value,'$.metadata.completedAt')='text'
            AND json_type(value,'$.metadata.startedAt')='text';
        PRAGMA user_version=5;
        COMMIT;`);
    }
    if (version < 6) {
      this.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE thread_turns ADD COLUMN settings TEXT CHECK(json_valid(settings));
        UPDATE thread_turns SET settings=(
          SELECT json_object('providerId',json_extract(metadata,'$.providerId'),
            'reasoningEffort',json_extract(metadata,'$.reasoningEffort'),
            'approvalPolicy',json_extract(metadata,'$.approvalPolicy'),
            'permissionProfile',json_extract(metadata,'$.permissionProfile'))
          FROM threads WHERE threads.id=thread_turns.thread_id)
          WHERE status IN ('running','waiting');
        PRAGMA user_version=6;
        COMMIT;`);
    }
    if (version < 7) {
      // Context checkpoints are derived from the canonical journal. The v7
      // replacement contract deliberately discards every partial-tail checkpoint.
      this.db.exec(`BEGIN IMMEDIATE;
        DELETE FROM context_checkpoints;
        PRAGMA user_version=7;
        COMMIT;`);
    }
  }

  turnSettings(turnId: string) {
    const row = this.db.prepare("SELECT settings FROM thread_turns WHERE id=?").get(turnId);
    if (typeof row?.settings !== "string") throw new Error("本地轮次缺少执行设置");
    return JSON.parse(row.settings) as Pick<
      LocalThread,
      "providerId" | "reasoningEffort" | "approvalPolicy" | "permissionProfile"
    >;
  }

  captureStep(turnId: string, settings: ReturnType<LocalJournal["turnSettings"]>, model: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE thread_turns SET settings=? WHERE id=?").run(JSON.stringify(settings), turnId);
      this.db
        .prepare(
          "INSERT INTO turn_models(turn_id,provider_id,model) VALUES(?,?,?) ON CONFLICT(turn_id) DO UPDATE SET provider_id=excluded.provider_id,model=excluded.model",
        )
        .run(turnId, settings.providerId, model);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordTurnModel(turnId: string, providerId: string, model: string) {
    const inserted = this.db
      .prepare("INSERT INTO turn_models(turn_id,provider_id,model) VALUES(?,?,?) ON CONFLICT(turn_id) DO NOTHING")
      .run(turnId, providerId, model);
    if (inserted.changes) return { turnId, providerId, model };
    const frozen = this.db.prepare("SELECT provider_id,model FROM turn_models WHERE turn_id=?").get(turnId);
    if (!frozen) throw new Error("本地轮次缺少持久化执行归因");
    return { turnId, providerId: String(frozen.provider_id), model: String(frozen.model) };
  }

  getFeedbackTarget(threadId: string, messageId: string) {
    const row = this.db
      .prepare(`SELECT
      COALESCE(i.turn_id,json_extract(i.value,'$.metadata.runId')) AS turn_id,
      COALESCE(t.status,json_extract(i.value,'$.metadata.status')) AS status,
      COALESCE(m.provider_id,json_extract(i.value,'$.metadata.providerId')) AS provider_id,
      COALESCE(m.model,json_extract(i.value,'$.metadata.model')) AS model
      FROM items i
      LEFT JOIN thread_turns t ON t.id=i.turn_id
      LEFT JOIN turn_models m ON m.turn_id=i.turn_id
      WHERE i.thread_id=? AND i.id=? AND json_extract(i.value,'$.role')='assistant'`)
      .get(threadId, messageId);
    if (!row || row.status === "running" || row.status === "streaming" || row.status === "waiting")
      throw new Error("本地回复尚未就绪");
    return {
      turn_id: typeof row.turn_id === "string" ? row.turn_id : null,
      provider_id: typeof row.provider_id === "string" ? row.provider_id : null,
      model: typeof row.model === "string" ? row.model : null,
    };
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
    ) SELECT p.id,p.value,p.turn_id,t.status,t.started_at,t.completed_at,t.duration_ms,m.provider_id,m.model
      FROM path p
      LEFT JOIN thread_turns t ON t.id=p.turn_id
      LEFT JOIN turn_models m ON m.turn_id=p.turn_id
      ORDER BY p.sequence`)
      .all({ thread: id, leaf });
  }

  get(id: string, selectedLeaf?: string): LocalThread {
    const row = this.db.prepare("SELECT metadata,leaf_id FROM threads WHERE id=?").get(id);
    if (!row) throw new Error("本地会话不存在");
    const metadata = parseThreadMetadata(String(row.metadata));
    const messages = this.path(id, selectedLeaf ?? (row.leaf_id as string | null)).map(readJournalMessage);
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

  save(thread: LocalThread, changePath = false, durationMs?: number): string | null {
    const { messages, branches: _branches, ...metadata } = thread;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO threads(id,metadata) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata",
        )
        .run(thread.id, JSON.stringify(metadata));
      let startedAt: string | null = null;
      if (thread.turnId) {
        const terminal = !["running", "waiting"].includes(thread.status);
        const row = this.db
          .prepare(
            `INSERT INTO thread_turns(id,thread_id,status,started_at,completed_at,duration_ms,error,settings)
             VALUES($turn,$thread,$status,$now,$end,CASE WHEN $end IS NOT NULL THEN coalesce($duration,0) END,$error,$settings)
             ON CONFLICT(id) DO UPDATE SET
               status=excluded.status,
               completed_at=COALESCE(thread_turns.completed_at, excluded.completed_at),
               duration_ms=COALESCE(thread_turns.duration_ms, CASE WHEN $end IS NOT NULL THEN
                 COALESCE($duration,max(0,round((julianday($end)-julianday(thread_turns.started_at))*86400000))) END),
               error=excluded.error
             RETURNING started_at`,
          )
          .get({
            turn: thread.turnId,
            thread: thread.id,
            status: thread.status,
            now: thread.updatedAt,
            end: terminal ? thread.updatedAt : null,
            duration: durationMs ?? null,
            error: thread.error,
            settings: JSON.stringify({
              providerId: thread.providerId,
              reasoningEffort: thread.reasoningEffort,
              approvalPolicy: thread.approvalPolicy,
              permissionProfile: thread.permissionProfile,
            }),
          });
        startedAt = String(row!.started_at);
      }
      const oldLeaf = this.db.prepare("SELECT leaf_id FROM threads WHERE id=?").get(thread.id)?.leaf_id as
        | string
        | null;
      if (!changePath && oldLeaf && !messages.some((message) => message.id === oldLeaf)) {
        throw new Error("local rollout history is not append-only");
      }
      // A detached fork owns its snapshot. For existing items the original Turn binding wins on every save.
      const turnMessage =
        "json_remove($message, '$.metadata.startedAt', '$.metadata.completedAt', '$.metadata.durationMs')";
      const insert = this.db.prepare(
        `INSERT INTO items(thread_id,id,sequence,turn_id,value,parent_id,created_at)
         VALUES($thread,$id,$sequence,$turn,CASE WHEN $turn IS NULL THEN $message ELSE ${turnMessage} END,$parent,$created)
         ON CONFLICT(thread_id,id) DO UPDATE SET
           value=CASE WHEN items.turn_id IS NULL THEN $message ELSE ${turnMessage} END
         WHERE items.parent_id IS excluded.parent_id`,
      );
      let seq = Number(
        this.db.prepare("SELECT COALESCE(MAX(sequence),-1) AS seq FROM items WHERE thread_id=?").get(thread.id)?.seq,
      );
      for (const [index, message] of messages.entries()) {
        if (
          !insert.run({
            thread: thread.id,
            id: message.id,
            sequence: ++seq,
            turn: thread.turnId,
            message: JSON.stringify(message),
            parent: messages[index - 1]?.id ?? null,
            created: thread.updatedAt,
          }).changes
        )
          throw new Error("local rollout history is not append-only");
      }
      this.db.prepare("UPDATE threads SET leaf_id=? WHERE id=?").run(messages.at(-1)?.id ?? null, thread.id);
      if (changePath) this.db.prepare("DELETE FROM context_checkpoints WHERE thread_id=?").run(thread.id);
      thread.branches = this.branches(thread.id, messages);
      const last = messages.at(-1);
      if (thread.turnId && thread.status !== "running" && last?.role === "assistant") {
        // Publish the same committed assistant message that a reopened thread uses for continuation.
        const item = this.db
          .prepare(`SELECT i.value,i.turn_id,t.status,t.started_at,t.completed_at,t.duration_ms,m.provider_id,m.model
            FROM items i JOIN thread_turns t ON t.id=i.turn_id JOIN turn_models m ON m.turn_id=t.id
            WHERE i.thread_id=? AND i.id=? AND i.turn_id=?`)
          .get(thread.id, last.id, thread.turnId);
        if (item) messages[messages.length - 1] = readJournalMessage(item);
      }
      this.db.exec("COMMIT");
      return startedAt;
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

function localMessageStatus(status: string): "streaming" | "completed" | "failed" | "cancelled" {
  if (status === "running") return "streaming";
  if (status === "cancelled") return "cancelled";
  if (status === "error" || status === "interrupted") return "failed";
  return "completed";
}
