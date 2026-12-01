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

import type { LocalThread, LocalThreadPage, ThreadListQuery } from "../../contracts/bridge.generated";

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

type LocalThreadMetadata = Omit<LocalThread, "messages" | "branches" | "historyCursor">;

function parseThreadMetadata(value: string): LocalThreadMetadata {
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
  return { ...record, contextUsage: parseContextUsage(record.contextUsage) } as LocalThreadMetadata;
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
    if (![0, 2, 3, 4, 5, 6, 7, 8].includes(version)) {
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
    if (version < 8)
      this.db.exec(`BEGIN IMMEDIATE;
      CREATE INDEX threads_recent ON threads(json_extract(metadata,'$.updatedAt') DESC,id DESC);
      CREATE INDEX threads_project_recent ON threads(json_extract(metadata,'$.workspace'),json_extract(metadata,'$.updatedAt') DESC,id DESC);
      CREATE INDEX items_by_parent ON items(thread_id,parent_id,sequence);
      PRAGMA user_version=8;
      COMMIT;`);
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

  list({ workspace, cursor }: ThreadListQuery = {}): LocalThreadPage {
    const limit = workspace ? 5 : 40;
    const predicates = [];
    const params: Record<string, string | number> = { limit: limit + 1 };
    if (workspace) {
      predicates.push("json_extract(metadata,'$.workspace')=$workspace");
      params.workspace = workspace;
    }
    if (cursor) {
      predicates.push("(json_extract(metadata,'$.updatedAt'),id)<($at,$id)");
      params.at = cursor.updatedAt;
      params.id = cursor.id;
    }
    const rows = this.db
      .prepare(`SELECT id,json_extract(metadata,'$.title') AS title,json_extract(metadata,'$.workspace') AS workspace,json_extract(metadata,'$.updatedAt') AS updatedAt
      FROM threads ${predicates.length ? "WHERE " + predicates.join(" AND ") : ""}
      ORDER BY updatedAt DESC,id DESC LIMIT $limit`)
      .all(params);
    const items = rows.slice(0, limit).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      workspace: String(row.workspace),
      updatedAt: String(row.updatedAt),
    }));
    const tail = items.at(-1);
    return { items, nextCursor: rows.length > limit && tail ? { updatedAt: tail.updatedAt, id: tail.id } : null };
  }

  projects(): string[] {
    return this.db
      .prepare(`SELECT json_extract(metadata,'$.workspace') AS workspace FROM threads GROUP BY workspace
      ORDER BY max(json_extract(metadata,'$.updatedAt')) DESC,max(id) DESC`)
      .all()
      .map((row) => String(row.workspace));
  }

  workspaceThreadIds(workspace: string) {
    return this.db
      .prepare("SELECT id FROM threads WHERE json_extract(metadata,'$.workspace')=?")
      .all(workspace)
      .map((row) => String(row.id));
  }

  runningThreadIds() {
    return this.db
      .prepare("SELECT id FROM threads WHERE json_extract(metadata,'$.status')='running'")
      .all()
      .map((row) => String(row.id));
  }

  page(id: string, cursor?: string) {
    return this.read(id, cursor, true);
  }
  get(id: string, selectedLeaf?: string) {
    return this.read(id, selectedLeaf, false);
  }
  private threadRow(id: string) {
    const row = this.db.prepare("SELECT metadata,leaf_id FROM threads WHERE id=?").get(id);
    if (!row) throw new Error("本地会话不存在");
    return row;
  }
  metadata(id: string) {
    return parseThreadMetadata(String(this.threadRow(id).metadata));
  }
  private read(id: string, leaf: string | undefined, paged: boolean): LocalThread {
    const row = this.threadRow(id);
    const weight = paged ? "length(CAST(i.value AS BLOB))" : "0";
    const path = this.db
      .prepare(`WITH RECURSIVE path(id,parent_id,sequence,depth,bytes) AS (
      SELECT i.id,i.parent_id,i.sequence,1,${weight} FROM items i WHERE i.thread_id=$thread AND i.id=$leaf
      UNION ALL SELECT i.id,i.parent_id,i.sequence,p.depth+1,p.bytes+${weight} FROM path p
        JOIN items i ON i.thread_id=$thread AND i.id=p.parent_id AND i.sequence<p.sequence
        ${paged ? "WHERE p.depth<40 AND p.bytes+length(CAST(i.value AS BLOB))<=1048576" : ""}
    ) SELECT p.id,p.parent_id,i.value,i.turn_id,t.status,t.started_at,t.completed_at,t.duration_ms,m.provider_id,m.model
      FROM path p CROSS JOIN items i ON i.thread_id=$thread AND i.id=p.id
      LEFT JOIN thread_turns t ON t.id=i.turn_id LEFT JOIN turn_models m ON m.turn_id=i.turn_id ORDER BY p.sequence`)
      .all({ thread: id, leaf: leaf ?? row.leaf_id ?? null });
    if (leaf && !path.length) throw new Error("本地历史消息不存在");
    const messages = path.map(readJournalMessage);
    return {
      ...parseThreadMetadata(String(row.metadata)),
      messages,
      branches: this.branches(id, messages),
      historyCursor: paged ? ((path[0]?.parent_id as string | null) ?? null) : null,
    };
  }
  private branches(id: string, messages: UIMessage[]): NonNullable<LocalThread["branches"]> {
    if (!messages.length) return [];
    // Drive SQLite from the small page. Reordering this join starts a thread-wide index scan.
    const rows = this.db
      .prepare(`WITH RECURSIVE siblings AS MATERIALIZED (
      SELECT s.id AS selected,c.id,c.parent_id,c.sequence,c.created_at,json_extract(c.value,'$.role') AS role
      FROM json_each($ids) j CROSS JOIN items s ON s.thread_id=$thread AND s.id=j.value
      CROSS JOIN items c ON c.thread_id=$thread AND c.parent_id IS s.parent_id
      WHERE EXISTS(SELECT 1 FROM items x WHERE x.thread_id=$thread AND x.parent_id IS s.parent_id AND x.id!=s.id)
    ), tree(root,id,sequence) AS (
      SELECT id,id,sequence FROM siblings UNION ALL
      SELECT t.root,i.id,i.sequence FROM tree t CROSS JOIN items i ON i.thread_id=$thread AND i.parent_id=t.id AND i.sequence>t.sequence
    ), leaves AS (SELECT root,id,max(sequence) FROM tree GROUP BY root)
    SELECT s.*,l.id AS leaf FROM siblings s JOIN leaves l ON l.root=s.id ORDER BY s.sequence`)
      .all({ thread: id, ids: JSON.stringify(messages.map((m) => m.id)) });
    const groups = new Map<string, NonNullable<LocalThread["branches"]>[number]>();
    for (const r of rows) {
      const selected = String(r.selected);
      const group = groups.get(selected) ?? {
        selected_message_id: selected,
        parent_message_id: r.parent_id as string | null,
        candidates: [],
      };
      group.candidates.push({
        message_id: String(r.id),
        leaf_message_id: String(r.leaf),
        role: r.role as UIMessage["role"],
        created_at: String(r.created_at),
      });
      groups.set(selected, group);
    }
    return [...groups.values()];
  }

  save(thread: LocalThread, changePath = false, durationMs?: number): string | null {
    const { messages, branches: _branches, historyCursor: _historyCursor, ...metadata } = thread;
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
      const first = changePath || !oldLeaf ? 0 : messages.findLastIndex((m) => m.id === oldLeaf);
      if (first < 0) throw new Error("local rollout history is not append-only");
      for (let index = first; index < messages.length; index++) {
        const message = messages[index]!;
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
      if (changePath) thread.branches = this.branches(thread.id, messages);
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
