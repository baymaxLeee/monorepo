import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  parseCheckpointState,
  classifyTurnRecovery,
  normalizePersistedTurnPluginSnapshot,
  type RuntimeContextCheckpoint,
  type RuntimeContextCheckpointWrite,
  toPersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type ResolvedTurnPluginSnapshot,
  type ToolEffectJournal,
} from "@repo/agent-runtime";
import type { UIMessage } from "ai";

import type { LocalThread, LocalThreadPage, ThreadListQuery } from "../../contracts/bridge.generated";

const authorizationModes = new Set(["ask-for-approval", "risk-based-approval", "full-access"]);
const contextUsageCategoryIds = new Set(["system", "tools", "rules", "skills", "mcp", "memory", "conversation"]);

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  return value;
}

export function localRuntimeDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)) ?? "null")
    .digest("hex");
}

export interface LocalRecoveryBoundaryInput {
  historyMessageId: string;
  historyRevision: number;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  workspaceDigest: string;
  compactorVersion: string;
  remoteBinding: string | null;
  snapshot: PersistedTurnRecoverySnapshot;
}

function readJournalMessage(item: Record<string, unknown>): UIMessage {
  const message = JSON.parse(String(item.content)) as UIMessage;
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
      historyRevision: Number(item.history_revision ?? 0),
      ...(typeof item.completed_at === "string" && { startedAt: item.started_at, completedAt: item.completed_at }),
      ...(typeof item.duration_ms === "number" && { durationMs: item.duration_ms }),
    },
  };
}

function feedbackTurnId(message: UIMessage): string | null {
  const metadata = message.metadata && typeof message.metadata === "object" ? message.metadata : {};
  const metadataRecord = metadata as Record<string, unknown>;
  const fork =
    "fork" in metadataRecord &&
    metadataRecord.fork &&
    typeof metadataRecord.fork === "object" &&
    !Array.isArray(metadataRecord.fork)
      ? (metadataRecord.fork as Record<string, unknown>)
      : {};
  const turnId = typeof fork.turnId === "string" ? fork.turnId : metadataRecord.runId;
  return typeof turnId === "string" ? turnId : null;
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

function parseThreadMetadata(row: Record<string, unknown>): LocalThreadMetadata {
  if (typeof row.authorization_mode !== "string" || !authorizationModes.has(row.authorization_mode)) {
    throw new Error("本地会话缺少有效的 authorizationMode");
  }
  const parseJson = (value: unknown) => (typeof value === "string" ? (JSON.parse(value) as unknown) : undefined);
  return {
    id: String(row.id),
    mode: "local",
    title: String(row.title),
    workspace: String(row.workspace),
    providerId: String(row.provider_id),
    reasoningEffort: String(row.reasoning_effort) as LocalThreadMetadata["reasoningEffort"],
    authorizationMode: row.authorization_mode as LocalThreadMetadata["authorizationMode"],
    pluginActivations: (parseJson(row.plugin_activations) ?? []) as LocalThreadMetadata["pluginActivations"],
    ...(row.client_capabilities == null
      ? {}
      : { clientCapabilities: parseJson(row.client_capabilities) as LocalThreadMetadata["clientCapabilities"] }),
    status: String(row.status) as LocalThreadMetadata["status"],
    turnId: row.active_turn_id == null ? null : String(row.active_turn_id),
    error: row.error == null ? null : String(row.error),
    updatedAt: String(row.updated_at),
    pendingInputs: [],
    contextUsage: parseContextUsage(parseJson(row.context_usage)),
  };
}

/** SQLite rollout store for the local host. Previous Desktop database filenames are intentionally not imported. */
export class LocalJournal {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.db = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (![0, 12].includes(version)) {
      this.db.close();
      throw new Error("本地 runtime 数据版本已失效，请重置本地会话数据库");
    }
    if (version === 0) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          turn_sequence INTEGER NOT NULL DEFAULT 0 CHECK(turn_sequence>=0),
          item_sequence INTEGER NOT NULL DEFAULT 0 CHECK(item_sequence>=0),
          history_revision INTEGER NOT NULL DEFAULT 0 CHECK(history_revision>=0),
          current_settings_revision INTEGER NOT NULL DEFAULT 1 CHECK(current_settings_revision>0),
          selected_item_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(id,selected_item_id) REFERENCES thread_items(thread_id,id) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(id,current_settings_revision) REFERENCES thread_settings(thread_id,revision) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE thread_settings (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK(revision>0),
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          reasoning_effort TEXT NOT NULL CHECK(reasoning_effort IN ('none','minimal','low','medium','high','xhigh','max')),
          authorization_mode TEXT NOT NULL CHECK(authorization_mode IN ('ask-for-approval','risk-based-approval','full-access')),
          created_at TEXT NOT NULL,
          PRIMARY KEY(thread_id,revision)
        );
        CREATE TABLE local_thread_state (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          workspace TEXT NOT NULL,
          plugin_activations TEXT NOT NULL CHECK(json_valid(plugin_activations)),
          client_capabilities TEXT CHECK(client_capabilities IS NULL OR json_valid(client_capabilities)),
          context_usage TEXT CHECK(context_usage IS NULL OR json_valid(context_usage))
        );
        CREATE TABLE thread_turns (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK(ordinal>0),
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          error TEXT,
          duration_ms INTEGER CHECK (duration_ms >= 0),
          input_item_id TEXT,
          output_item_id TEXT,
          UNIQUE(thread_id,id),
          UNIQUE(thread_id,ordinal),
          FOREIGN KEY(thread_id,input_item_id) REFERENCES thread_items(thread_id,id) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(thread_id,output_item_id) REFERENCES thread_items(thread_id,id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE thread_items (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK(ordinal>0),
          turn_id TEXT REFERENCES thread_turns(id),
          feedback_turn_id TEXT,
          feedback_provider_id TEXT,
          feedback_model TEXT,
          role TEXT NOT NULL,
          content TEXT NOT NULL CHECK(json_valid(content)),
          status TEXT NOT NULL DEFAULT 'ok',
          parent_item_id TEXT,
          branch_index INTEGER NOT NULL DEFAULT 0 CHECK(branch_index>=0),
          revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK ((feedback_turn_id IS NULL AND feedback_provider_id IS NULL AND feedback_model IS NULL)
            OR (feedback_turn_id IS NOT NULL AND feedback_provider_id IS NOT NULL AND feedback_model IS NOT NULL)),
          PRIMARY KEY(thread_id, id),
          UNIQUE(thread_id, ordinal),
          UNIQUE(thread_id,parent_item_id,branch_index),
          FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(thread_id,parent_item_id) REFERENCES thread_items(thread_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE thread_item_versions (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK(revision>0),
          content TEXT NOT NULL CHECK(json_valid(content)),
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(thread_id,item_id,revision)
        );
        CREATE TRIGGER thread_items_revision_guard
          BEFORE UPDATE OF content,status,revision ON thread_items
          WHEN NEW.revision != OLD.revision + 1 AND NOT (
            NEW.revision = OLD.revision AND EXISTS (
              SELECT 1 FROM thread_item_versions v
              WHERE v.thread_id=NEW.thread_id AND v.item_id=NEW.id AND v.revision=NEW.revision
                AND v.content IS NEW.content AND v.status IS NEW.status
            )
          )
        BEGIN
          SELECT RAISE(ABORT,'thread item revision must advance exactly once');
        END;
        CREATE TRIGGER thread_items_append_initial_version
          BEFORE INSERT ON thread_items
        BEGIN
          INSERT OR IGNORE INTO thread_item_versions(thread_id,item_id,revision,content,status,created_at)
          VALUES(NEW.thread_id,NEW.id,NEW.revision,NEW.content,NEW.status,NEW.updated_at);
        END;
        CREATE TRIGGER thread_items_append_next_version
          BEFORE UPDATE OF content,status,revision ON thread_items
          WHEN NEW.revision = OLD.revision + 1
        BEGIN
          INSERT INTO thread_item_versions(thread_id,item_id,revision,content,status,created_at)
          VALUES(NEW.thread_id,NEW.id,NEW.revision,NEW.content,NEW.status,NEW.updated_at);
        END;
        CREATE TABLE turn_attempts (
          turn_id TEXT NOT NULL,
          attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>0),
          thread_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          history_item_id TEXT,
          history_revision INTEGER NOT NULL CHECK(history_revision>=0),
          settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
          next_settings_revision INTEGER NOT NULL CHECK(next_settings_revision>0),
          status TEXT NOT NULL,
          error TEXT,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          PRIMARY KEY(turn_id,attempt_epoch),
          FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id) ON DELETE CASCADE,
          FOREIGN KEY(thread_id,history_item_id) REFERENCES thread_items(thread_id,id) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(thread_id,settings_revision) REFERENCES thread_settings(thread_id,revision) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(thread_id,next_settings_revision) REFERENCES thread_settings(thread_id,revision) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE turn_inputs (
          turn_id TEXT NOT NULL,
          id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          text TEXT NOT NULL,
          parts TEXT CHECK(parts IS NULL OR json_valid(parts)),
          state TEXT NOT NULL,
          step_number INTEGER,
          reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(turn_id,id),
          FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id) ON DELETE CASCADE
        );
        CREATE TABLE context_checkpoints (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          covered_item_id TEXT NOT NULL,
          state_json TEXT NOT NULL CHECK(json_valid(state_json)),
          estimated_tokens INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE turn_plugin_snapshots (
          turn_id TEXT PRIMARY KEY REFERENCES thread_turns(id) ON DELETE CASCADE,
          snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
          created_at TEXT NOT NULL
        );
        CREATE TABLE turn_recovery_boundaries (
          turn_id TEXT NOT NULL,
          attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>0),
          step_index INTEGER NOT NULL CHECK(step_index>=-1),
          thread_id TEXT NOT NULL,
          history_item_id TEXT NOT NULL,
          history_revision INTEGER NOT NULL CHECK(history_revision>0),
          settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
          history_digest TEXT NOT NULL CHECK(length(history_digest)=64),
          instruction_digest TEXT NOT NULL CHECK(length(instruction_digest)=64),
          tool_catalog_digest TEXT NOT NULL CHECK(length(tool_catalog_digest)=64),
          workspace_digest TEXT NOT NULL CHECK(length(workspace_digest)=64),
          compactor_version TEXT NOT NULL,
          remote_binding TEXT,
          snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_extract(snapshot_json,'$.schemaVersion')=3),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(turn_id,attempt_epoch,step_index),
          FOREIGN KEY(turn_id,attempt_epoch) REFERENCES turn_attempts(turn_id,attempt_epoch) ON DELETE CASCADE,
          FOREIGN KEY(thread_id,history_item_id) REFERENCES thread_items(thread_id,id) DEFERRABLE INITIALLY DEFERRED,
          FOREIGN KEY(thread_id,settings_revision) REFERENCES thread_settings(thread_id,revision) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE turn_steps (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>0),
          settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
          step_index INTEGER NOT NULL CHECK(step_index>=0),
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE(turn_id,attempt_epoch,step_index),
          FOREIGN KEY(turn_id,attempt_epoch) REFERENCES turn_attempts(turn_id,attempt_epoch) ON DELETE CASCADE,
          FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id) ON DELETE CASCADE,
          FOREIGN KEY(thread_id,settings_revision) REFERENCES thread_settings(thread_id,revision) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE tool_effects (
          id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          attempt_epoch INTEGER NOT NULL CHECK(attempt_epoch>0),
          item_id TEXT,
          step_index INTEGER,
          tool_name TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
          input_digest TEXT NOT NULL CHECK(length(input_digest)=64),
          input_json TEXT CHECK(input_json IS NULL OR json_valid(input_json)),
          output_json TEXT CHECK(output_json IS NULL OR json_valid(output_json)),
          error TEXT,
          duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms>=0),
          created_at TEXT NOT NULL,
          completed_at TEXT,
          PRIMARY KEY(turn_id,id),
          FOREIGN KEY(turn_id,attempt_epoch) REFERENCES turn_attempts(turn_id,attempt_epoch) ON DELETE CASCADE,
          FOREIGN KEY(turn_id,attempt_epoch,step_index) REFERENCES turn_steps(turn_id,attempt_epoch,step_index)
        );
        CREATE INDEX threads_recent ON threads(updated_at DESC,id DESC);
        CREATE INDEX threads_project_recent ON local_thread_state(workspace,thread_id);
        CREATE INDEX thread_settings_latest ON thread_settings(thread_id,revision DESC);
        CREATE INDEX thread_items_by_parent ON thread_items(thread_id,parent_item_id,ordinal);
        CREATE INDEX thread_item_versions_latest ON thread_item_versions(thread_id,item_id,revision DESC);
        CREATE INDEX turn_inputs_pending ON turn_inputs(turn_id,state,created_at);
        CREATE INDEX turn_recovery_boundaries_thread ON turn_recovery_boundaries(thread_id,created_at);
        CREATE INDEX tool_effects_turn ON tool_effects(turn_id);
        PRAGMA user_version=12;
        COMMIT;`);
    }
  }

  turnSettings(turnId: string) {
    const row = this.db
      .prepare(`SELECT s.provider_id,s.reasoning_effort,s.authorization_mode
        FROM turn_attempts a JOIN thread_settings s
          ON s.thread_id=a.thread_id AND s.revision=a.next_settings_revision
        WHERE a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (!row) throw new Error("本地轮次缺少执行设置");
    return {
      providerId: String(row.provider_id),
      reasoningEffort: String(row.reasoning_effort),
      authorizationMode: String(row.authorization_mode),
    } as Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">;
  }

  activeTurnSettingsTarget(turnId: string) {
    const row = this.db
      .prepare(`SELECT a.attempt_epoch,a.status,s.revision,s.provider_id,s.model,s.reasoning_effort,s.authorization_mode
        FROM turn_attempts a JOIN thread_settings s
          ON s.thread_id=a.thread_id AND s.revision=a.next_settings_revision
        WHERE a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (!row || !["running", "waiting"].includes(String(row.status))) return null;
    return {
      turnId,
      attemptEpoch: Number(row.attempt_epoch),
      settings: {
        revision: Number(row.revision),
        providerId: String(row.provider_id),
        model: String(row.model),
        reasoningEffort: String(row.reasoning_effort) as LocalThread["reasoningEffort"],
        authorizationMode: String(row.authorization_mode) as LocalThread["authorizationMode"],
      },
    };
  }

  turnAdmissionSettings(turnId: string) {
    const row = this.db
      .prepare(`SELECT s.provider_id,s.reasoning_effort,s.authorization_mode
        FROM turn_attempts a JOIN thread_settings s
          ON s.thread_id=a.thread_id AND s.revision=a.settings_revision
        WHERE a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (!row) throw new Error("本地轮次缺少 admission 设置快照");
    return {
      providerId: String(row.provider_id),
      reasoningEffort: String(row.reasoning_effort),
      authorizationMode: String(row.authorization_mode),
    } as Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">;
  }

  turnSettingsRevision(turnId: string): number {
    const row = this.db
      .prepare(`SELECT next_settings_revision AS revision FROM turn_attempts
        WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (typeof row?.revision !== "number") throw new Error("本地轮次缺少 next-step 设置快照");
    return row.revision;
  }

  settingsRevision(threadId: string): number {
    const row = this.db.prepare("SELECT current_settings_revision AS revision FROM threads WHERE id=?").get(threadId);
    if (typeof row?.revision !== "number") throw new Error("本地会话缺少设置快照");
    return row.revision;
  }

  threadModel(threadId: string): string {
    const row = this.db
      .prepare(`SELECT s.model FROM threads t JOIN thread_settings s
        ON s.thread_id=t.id AND s.revision=t.current_settings_revision WHERE t.id=?`)
      .get(threadId);
    if (typeof row?.model !== "string") throw new Error("本地会话缺少当前模型快照");
    return row.model;
  }

  updateTurnSettings(
    target: NonNullable<ReturnType<LocalJournal["activeTurnSettingsTarget"]>>,
    patch: Partial<Pick<LocalThread, "reasoningEffort" | "authorizationMode">> &
      ({ providerId?: never; model?: never } | { providerId: string; model: string }),
  ): {
    revision: number;
    settings: NonNullable<ReturnType<LocalJournal["activeTurnSettingsTarget"]>>["settings"];
  } | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const attempt = this.db
        .prepare("SELECT * FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1")
        .get(target.turnId);
      if (
        !attempt ||
        Number(attempt.attempt_epoch) !== target.attemptEpoch ||
        !["running", "waiting"].includes(String(attempt.status))
      ) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const current = this.db
        .prepare(`SELECT revision,provider_id,model,reasoning_effort,authorization_mode
          FROM thread_settings WHERE thread_id=? AND revision=?`)
        .get(attempt.thread_id, attempt.next_settings_revision);
      if (!current) throw new Error("本地轮次缺少 next-step 设置快照");
      const settings = {
        providerId: patch.providerId ?? String(current.provider_id),
        reasoningEffort: patch.reasoningEffort ?? String(current.reasoning_effort),
        authorizationMode: patch.authorizationMode ?? String(current.authorization_mode),
      } as Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">;
      const model = patch.model ?? String(current.model);
      const revision = this.ensureTurnSettings(
        target.turnId,
        String(attempt.thread_id),
        target.attemptEpoch,
        settings,
        model,
        new Date().toISOString(),
      );
      this.db.exec("COMMIT");
      return { revision, settings: { revision, ...settings, model } };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recoveryBinding(turnId: string): {
    attemptEpoch: number;
    operation: PersistedTurnRecoverySnapshot["execution"]["operation"];
    historyMessageId: string;
    historyRevision: number;
  } {
    const row = this.db
      .prepare(`SELECT a.attempt_epoch,a.operation,a.history_item_id,a.history_revision,b.snapshot_json
        FROM turn_attempts a LEFT JOIN turn_recovery_boundaries b
          ON b.turn_id=a.turn_id AND b.attempt_epoch=a.attempt_epoch AND b.step_index=-1
        WHERE a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (!row || typeof row.history_item_id !== "string") throw new Error("本地轮次缺少恢复历史边界");
    const operation =
      row.operation === "recovery" && typeof row.snapshot_json === "string"
        ? (JSON.parse(row.snapshot_json) as PersistedTurnRecoverySnapshot).execution.operation
        : String(row.operation);
    return {
      attemptEpoch: Number(row.attempt_epoch),
      operation:
        operation === "tool-continuation"
          ? "tool-continuation"
          : operation === "edit-message"
            ? "edit-message"
            : operation === "regenerate-message"
              ? "regenerate-message"
              : "submit-message",
      historyMessageId: row.history_item_id,
      historyRevision: Number(row.history_revision),
    };
  }

  private appendSettings(
    threadId: string,
    settings: Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">,
    model: string,
    now: string,
  ): number {
    const revision = Number(
      this.db
        .prepare("SELECT COALESCE(max(revision),0)+1 AS revision FROM thread_settings WHERE thread_id=?")
        .get(threadId)?.revision ?? 1,
    );
    this.db
      .prepare(`INSERT INTO thread_settings
        (thread_id,revision,provider_id,model,reasoning_effort,authorization_mode,created_at)
        VALUES(?,?,?,?,?,?,?)`)
      .run(threadId, revision, settings.providerId, model, settings.reasoningEffort, settings.authorizationMode, now);
    return revision;
  }

  private ensureThreadSettings(
    threadId: string,
    settings: Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">,
    model: string,
    now: string,
  ): number {
    const current = this.db
      .prepare(`SELECT s.revision,s.provider_id,s.model,s.reasoning_effort,s.authorization_mode
        FROM threads t JOIN thread_settings s
          ON s.thread_id=t.id AND s.revision=t.current_settings_revision
        WHERE t.id=?`)
      .get(threadId);
    if (
      current &&
      current.provider_id === settings.providerId &&
      current.model === model &&
      current.reasoning_effort === settings.reasoningEffort &&
      current.authorization_mode === settings.authorizationMode
    )
      return Number(current.revision);
    const revision = this.appendSettings(threadId, settings, model, now);
    this.db.prepare("UPDATE threads SET current_settings_revision=? WHERE id=?").run(revision, threadId);
    return revision;
  }

  private ensureTurnSettings(
    turnId: string,
    threadId: string,
    attemptEpoch: number,
    settings: Pick<LocalThread, "providerId" | "reasoningEffort" | "authorizationMode">,
    model: string,
    now: string,
  ): number {
    const current = this.db
      .prepare(`SELECT s.revision,s.provider_id,s.model,s.reasoning_effort,s.authorization_mode
        FROM turn_attempts a JOIN thread_settings s
          ON s.thread_id=a.thread_id AND s.revision=a.next_settings_revision
        WHERE a.turn_id=? AND a.attempt_epoch=?`)
      .get(turnId, attemptEpoch);
    if (!current) throw new Error("本地轮次缺少 next-step 设置快照");
    if (
      current.provider_id === settings.providerId &&
      current.model === model &&
      current.reasoning_effort === settings.reasoningEffort &&
      current.authorization_mode === settings.authorizationMode
    )
      return Number(current.revision);
    const revision = this.appendSettings(threadId, settings, model, now);
    this.db
      .prepare("UPDATE turn_attempts SET next_settings_revision=? WHERE turn_id=? AND attempt_epoch=?")
      .run(revision, turnId, attemptEpoch);
    return revision;
  }

  persistRecoveryBoundary(turnId: string, input: LocalRecoveryBoundaryInput): void {
    const now = new Date().toISOString();
    const attempt = this.db
      .prepare(`SELECT * FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1`)
      .get(turnId);
    if (
      !attempt ||
      attempt.history_item_id !== input.historyMessageId ||
      Number(attempt.history_revision) !== input.historyRevision
    )
      throw new Error("本地恢复边界与 rollout 历史不一致");
    const value = {
      turn: turnId,
      epoch: Number(attempt.attempt_epoch),
      step: -1,
      thread: String(attempt.thread_id),
      history: input.historyMessageId,
      historyRevision: input.historyRevision,
      settingsRevision: Number(attempt.settings_revision),
      historyDigest: input.historyDigest,
      instructionDigest: input.instructionDigest,
      toolCatalogDigest: input.toolCatalogDigest,
      workspaceDigest: input.workspaceDigest,
      compactorVersion: input.compactorVersion,
      remoteBinding: input.remoteBinding,
      snapshot: JSON.stringify(input.snapshot),
      now,
    };
    const inserted = this.db
      .prepare(`INSERT INTO turn_recovery_boundaries
        (turn_id,attempt_epoch,step_index,thread_id,history_item_id,history_revision,settings_revision,
         history_digest,instruction_digest,tool_catalog_digest,workspace_digest,compactor_version,
         remote_binding,snapshot_json,created_at,updated_at)
        VALUES($turn,$epoch,$step,$thread,$history,$historyRevision,$settingsRevision,$historyDigest,
          $instructionDigest,$toolCatalogDigest,$workspaceDigest,$compactorVersion,$remoteBinding,$snapshot,$now,$now)
        ON CONFLICT(turn_id,attempt_epoch,step_index) DO NOTHING`)
      .run(value);
    if (inserted.changes) return;
    const existing = this.db
      .prepare(`SELECT history_item_id,history_revision,settings_revision,history_digest,instruction_digest,
        tool_catalog_digest,workspace_digest,compactor_version,remote_binding,snapshot_json
        FROM turn_recovery_boundaries WHERE turn_id=? AND attempt_epoch=? AND step_index=-1`)
      .get(turnId, value.epoch);
    const expected = [
      input.historyMessageId,
      input.historyRevision,
      value.settingsRevision,
      input.historyDigest,
      input.instructionDigest,
      input.toolCatalogDigest,
      input.workspaceDigest,
      input.compactorVersion,
      input.remoteBinding,
      value.snapshot,
    ];
    const actual = existing
      ? [
          existing.history_item_id,
          existing.history_revision,
          existing.settings_revision,
          existing.history_digest,
          existing.instruction_digest,
          existing.tool_catalog_digest,
          existing.workspace_digest,
          existing.compactor_version,
          existing.remote_binding,
          existing.snapshot_json,
        ]
      : [];
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("本地恢复边界不可变");
  }

  captureStep(
    target: NonNullable<ReturnType<LocalJournal["activeTurnSettingsTarget"]>>,
    recoveryExecution: Pick<
      PersistedTurnRecoverySnapshot["execution"],
      "reasoningEffort" | "authorizationMode" | "instructions" | "providerBinding"
    >,
  ): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turn = this.db.prepare("SELECT thread_id FROM thread_turns WHERE id=?").get(target.turnId);
      if (!turn) throw new Error("本地轮次不存在");
      const now = new Date().toISOString();
      const threadId = String(turn.thread_id);
      const attempt = this.db
        .prepare(`SELECT a.attempt_epoch,a.status,s.revision,s.provider_id,s.model,s.reasoning_effort,s.authorization_mode
          FROM turn_attempts a JOIN thread_settings s
            ON s.thread_id=a.thread_id AND s.revision=?
          WHERE a.turn_id=? ORDER BY a.attempt_epoch DESC LIMIT 1`)
        .get(target.settings.revision, target.turnId);
      if (!attempt || Number(attempt.attempt_epoch) !== target.attemptEpoch || attempt.status !== "running")
        throw new Error("本地 model step 的目标 attempt 已经变化");
      const epoch = target.attemptEpoch;
      const revision = target.settings.revision;
      if (
        recoveryExecution.providerBinding.id !== attempt.provider_id ||
        recoveryExecution.providerBinding.model !== attempt.model ||
        recoveryExecution.reasoningEffort !== attempt.reasoning_effort ||
        recoveryExecution.authorizationMode !== attempt.authorization_mode
      )
        throw new Error("本地 model step 设置与 attempt next-step 快照不一致");
      const previous = this.db
        .prepare(`SELECT * FROM turn_recovery_boundaries
          WHERE turn_id=? AND attempt_epoch=? ORDER BY step_index DESC LIMIT 1`)
        .get(target.turnId, epoch);
      if (!previous) throw new Error("本地 model step 缺少 attempt 恢复边界");
      const step = Number(
        this.db
          .prepare(`SELECT COALESCE(max(step_index),-1)+1 AS step FROM turn_steps
            WHERE turn_id=? AND attempt_epoch=?`)
          .get(target.turnId, epoch)?.step ?? 0,
      );
      this.db
        .prepare(`INSERT INTO turn_steps
          (id,thread_id,turn_id,attempt_epoch,settings_revision,step_index,kind,status,created_at)
          VALUES(?,?,?,?,?,?,'model','running',?)`)
        .run(`${target.turnId}:${epoch}:${step}`, threadId, target.turnId, epoch, revision, step, now);
      const snapshot = JSON.parse(String(previous.snapshot_json)) as PersistedTurnRecoverySnapshot;
      snapshot.execution = { ...snapshot.execution, ...recoveryExecution };
      this.db
        .prepare(`INSERT INTO turn_recovery_boundaries
          (turn_id,attempt_epoch,step_index,thread_id,history_item_id,history_revision,settings_revision,
           history_digest,instruction_digest,tool_catalog_digest,workspace_digest,compactor_version,
           remote_binding,snapshot_json,created_at,updated_at)
          SELECT turn_id,attempt_epoch,?,thread_id,history_item_id,history_revision,?,history_digest,?,
            tool_catalog_digest,workspace_digest,compactor_version,remote_binding,?,?,?
          FROM turn_recovery_boundaries WHERE turn_id=? AND attempt_epoch=? AND step_index=?`)
        .run(
          step,
          revision,
          localRuntimeDigest(recoveryExecution.instructions),
          JSON.stringify(snapshot),
          now,
          now,
          target.turnId,
          epoch,
          Number(previous.step_index),
        );
      this.db.exec("COMMIT");
      return step;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finishStep(turnId: string, stepIndex: number, status: "completed" | "failed" = "completed"): void {
    const attempt = this.db
      .prepare("SELECT attempt_epoch FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1")
      .get(turnId);
    if (!attempt) throw new Error("本地轮次缺少执行 attempt");
    const changed = this.db
      .prepare(`UPDATE turn_steps SET status=?,completed_at=?
        WHERE turn_id=? AND attempt_epoch=? AND step_index=? AND status='running'`)
      .run(status, new Date().toISOString(), turnId, Number(attempt.attempt_epoch), stepIndex);
    if (changed.changes !== 1) throw new Error("本地 model step 状态已经变化");
  }

  toolEffectJournal(turnId: string): ToolEffectJournal {
    return {
      claim: async ({ toolCallId, toolName, input }) => {
        const inputDigest = localRuntimeDigest(input);
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const existing = this.db
            .prepare("SELECT * FROM tool_effects WHERE turn_id=? AND id=?")
            .get(turnId, toolCallId);
          if (existing) {
            if (existing.tool_name !== toolName || existing.input_digest !== inputDigest)
              throw new Error("本地工具调用标识已绑定到不同输入");
            if (existing.status === "running") throw new Error("本地工具副作用尚未确认，禁止自动重放");
            this.db.exec("COMMIT");
            return {
              state: "replay" as const,
              ...(existing.output_json == null ? {} : { output: JSON.parse(String(existing.output_json)) }),
              ...(typeof existing.error === "string" ? { error: existing.error } : {}),
            };
          }
          const step = this.db
            .prepare(`SELECT s.attempt_epoch,s.step_index FROM turn_steps s
              WHERE s.turn_id=? ORDER BY s.attempt_epoch DESC,s.step_index DESC LIMIT 1`)
            .get(turnId);
          if (!step) throw new Error("本地工具调用缺少 model step");
          this.db
            .prepare(`INSERT INTO tool_effects
              (id,turn_id,attempt_epoch,item_id,step_index,tool_name,status,input_digest,input_json,created_at)
              VALUES(?,?,?,NULL,?,?,'running',?,?,?)`)
            .run(
              toolCallId,
              turnId,
              Number(step.attempt_epoch),
              Number(step.step_index),
              toolName,
              inputDigest,
              JSON.stringify(canonicalValue(input) ?? null),
              new Date().toISOString(),
            );
          this.db.exec("COMMIT");
          return { state: "execute" as const };
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      },
      settle: async ({ toolCallId, status, output, error, durationMs }) => {
        const changed = this.db
          .prepare(`UPDATE tool_effects SET status=?,output_json=?,error=?,duration_ms=?,completed_at=?
            WHERE turn_id=? AND id=? AND status='running'`)
          .run(
            status,
            output === undefined ? null : JSON.stringify(canonicalValue(output) ?? null),
            error ?? null,
            durationMs,
            new Date().toISOString(),
            turnId,
            toolCallId,
          );
        if (changed.changes !== 1) throw new Error("本地工具副作用状态已经变化");
      },
    };
  }

  getFeedbackTarget(threadId: string, messageId: string) {
    const row = this.db
      .prepare(`SELECT
      COALESCE(i.turn_id,i.feedback_turn_id) AS turn_id,
      i.status AS item_status,
      t.status AS turn_status,
      COALESCE((SELECT s.provider_id FROM turn_steps p JOIN thread_settings s
        ON s.thread_id=p.thread_id AND s.revision=p.settings_revision
        WHERE p.turn_id=t.id AND p.kind='model'
        ORDER BY p.attempt_epoch DESC,p.step_index DESC LIMIT 1),i.feedback_provider_id) AS provider_id,
      COALESCE((SELECT s.model FROM turn_steps p JOIN thread_settings s
        ON s.thread_id=p.thread_id AND s.revision=p.settings_revision
        WHERE p.turn_id=t.id AND p.kind='model'
        ORDER BY p.attempt_epoch DESC,p.step_index DESC LIMIT 1),i.feedback_model) AS model
      FROM thread_items i
      LEFT JOIN thread_turns t ON t.id=i.turn_id
      WHERE i.thread_id=? AND i.id=? AND i.role='assistant'`)
      .get(threadId, messageId);
    if (
      !row ||
      row.item_status === "streaming" ||
      row.turn_status === "running" ||
      row.turn_status === "cancel_requested" ||
      row.turn_status === "waiting"
    )
      throw new Error("本地回复尚未就绪");
    return {
      turn_id: typeof row.turn_id === "string" ? row.turn_id : null,
      provider_id: typeof row.provider_id === "string" ? row.provider_id : null,
      model: typeof row.model === "string" ? row.model : null,
    };
  }

  rebuildItemProjection(threadId: string, itemId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare("SELECT revision,content,status FROM thread_items WHERE thread_id=? AND id=?")
        .get(threadId, itemId);
      if (!current) throw new Error("本地历史消息不存在");
      const durable = this.db
        .prepare(`SELECT revision,content,status,created_at FROM thread_item_versions
          WHERE thread_id=? AND item_id=? ORDER BY revision DESC LIMIT 1`)
        .get(threadId, itemId);
      if (!durable) throw new Error("本地历史消息缺少持久版本");
      if (Number(current.revision) !== Number(durable.revision)) {
        throw new Error("本地消息投影 revision 与持久版本不一致");
      }
      if (current.content === durable.content && current.status === durable.status) {
        this.db.exec("COMMIT");
        return false;
      }
      const repaired = this.db
        .prepare(`UPDATE thread_items SET content=?,status=?,updated_at=?
          WHERE thread_id=? AND id=? AND revision=?`)
        .run(durable.content, durable.status, durable.created_at, threadId, itemId, durable.revision);
      if (repaired.changes !== 1) throw new Error("本地消息投影修复期间发生变化");
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  list({ workspace, cursor }: ThreadListQuery = {}): LocalThreadPage {
    const limit = workspace ? 5 : 40;
    const predicates = [];
    const params: Record<string, string | number> = { limit: limit + 1 };
    if (workspace) {
      predicates.push("s.workspace=$workspace");
      params.workspace = workspace;
    }
    if (cursor) {
      predicates.push("(t.updated_at,t.id)<($at,$id)");
      params.at = cursor.updatedAt;
      params.id = cursor.id;
    }
    const rows = this.db
      .prepare(`SELECT t.id,s.title,s.workspace,t.updated_at AS updatedAt
      FROM threads t JOIN local_thread_state s ON s.thread_id=t.id ${predicates.length ? "WHERE " + predicates.join(" AND ") : ""}
      ORDER BY t.updated_at DESC,t.id DESC LIMIT $limit`)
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
      .prepare(`SELECT s.workspace FROM local_thread_state s JOIN threads t ON t.id=s.thread_id GROUP BY s.workspace
      ORDER BY max(t.updated_at) DESC,max(t.id) DESC`)
      .all()
      .map((row) => String(row.workspace));
  }

  workspaceThreadIds(workspace: string) {
    return this.db
      .prepare("SELECT thread_id AS id FROM local_thread_state WHERE workspace=?")
      .all(workspace)
      .map((row) => String(row.id));
  }

  claimStartupRecoveries(): {
    recover: Array<{ threadId: string; decision: "resume-next-step" | "regenerate-model" }>;
    interrupt: Array<{ threadId: string; error: string }>;
  } {
    const result: {
      recover: Array<{ threadId: string; decision: "resume-next-step" | "regenerate-model" }>;
      interrupt: Array<{ threadId: string; error: string }>;
    } = { recover: [], interrupt: [] };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turns = this.db
        .prepare(`SELECT t.id,t.thread_id,t.status,t.output_item_id FROM thread_turns t
          WHERE t.status IN ('running','cancel_requested') ORDER BY t.thread_id`)
        .all();
      const now = new Date().toISOString();
      for (const turn of turns) {
        const turnId = String(turn.id);
        const threadId = String(turn.thread_id);
        const attempt = this.db
          .prepare("SELECT * FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1")
          .get(turnId);
        if (!attempt) continue;
        const boundary = this.db
          .prepare(`SELECT * FROM turn_recovery_boundaries WHERE turn_id=? AND attempt_epoch=?
            ORDER BY step_index DESC LIMIT 1`)
          .get(turnId, Number(attempt.attempt_epoch));
        const effects = this.db.prepare("SELECT status FROM tool_effects WHERE turn_id=?").all(turnId);
        const toolEffect = effects.some(({ status }) => status === "running")
          ? "unconfirmed"
          : effects.some(({ status }) => status === "completed" || status === "failed")
            ? "committed"
            : "none";
        const committedStep =
          turn.output_item_id != null &&
          (Number(boundary?.step_index ?? -1) < 0
            ? attempt.operation === "recovery" || attempt.operation === "tool-continuation"
            : Boolean(
                this.db
                  .prepare(`SELECT 1 AS present FROM turn_steps
                    WHERE turn_id=? AND attempt_epoch=? AND step_index=? AND status='completed' LIMIT 1`)
                  .get(turnId, Number(attempt.attempt_epoch), Number(boundary?.step_index)),
              ));
        const decision = classifyTurnRecovery({
          hasRecoveryBoundary: Boolean(boundary),
          cancellationRequested: turn.status === "cancel_requested",
          waitingForClient: false,
          committedStep,
          toolEffect,
        });
        if ((decision === "resume-next-step" || decision === "regenerate-model") && boundary) {
          const epoch = Number(attempt.attempt_epoch) + 1;
          const recoverySettingsRevision =
            decision === "resume-next-step"
              ? Number(attempt.next_settings_revision)
              : Number(boundary.settings_revision);
          this.db
            .prepare(`UPDATE turn_attempts SET status='interrupted',error='attempt host exited',completed_at=?
              WHERE turn_id=? AND attempt_epoch=?`)
            .run(now, turnId, Number(attempt.attempt_epoch));
          this.db
            .prepare(`INSERT INTO turn_attempts
              (turn_id,attempt_epoch,thread_id,operation,history_item_id,history_revision,settings_revision,next_settings_revision,status,started_at)
              VALUES(?,?,?,'recovery',?,?,?,?, 'running',?)`)
            .run(
              turnId,
              epoch,
              threadId,
              boundary.history_item_id,
              boundary.history_revision,
              recoverySettingsRevision,
              recoverySettingsRevision,
              now,
            );
          this.db
            .prepare(`INSERT INTO turn_recovery_boundaries
              (turn_id,attempt_epoch,step_index,thread_id,history_item_id,history_revision,settings_revision,
               history_digest,instruction_digest,tool_catalog_digest,workspace_digest,compactor_version,
               remote_binding,snapshot_json,created_at,updated_at)
              SELECT turn_id,?,-1,thread_id,history_item_id,history_revision,settings_revision,history_digest,
                instruction_digest,tool_catalog_digest,workspace_digest,compactor_version,remote_binding,snapshot_json,?,?
              FROM turn_recovery_boundaries WHERE turn_id=? AND attempt_epoch=? AND step_index=?`)
            .run(epoch, now, now, turnId, Number(attempt.attempt_epoch), Number(boundary.step_index));
          result.recover.push({ threadId, decision });
          continue;
        }
        const error =
          decision === "reconcile-effect"
            ? "应用退出时存在未确认的工具副作用，已阻止自动重放"
            : "应用上次异常退出，且没有完整的 model-step 恢复边界";
        this.db
          .prepare(`UPDATE turn_attempts SET status='interrupted',error=?,completed_at=?
            WHERE turn_id=? AND attempt_epoch=?`)
          .run(error, now, turnId, Number(attempt.attempt_epoch));
        this.db
          .prepare("UPDATE thread_turns SET status='interrupted',error=?,completed_at=? WHERE id=?")
          .run(error, now, turnId);
        result.interrupt.push({ threadId, error });
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  page(id: string, cursor?: string) {
    return this.read(id, cursor, true);
  }
  get(id: string, selectedLeaf?: string) {
    return this.read(id, selectedLeaf, false);
  }
  private threadRow(id: string) {
    const row = this.db
      .prepare(`SELECT t.*,l.*,s.provider_id,s.model,s.reasoning_effort,s.authorization_mode,
        CASE latest.status WHEN 'completed' THEN 'idle' WHEN 'failed' THEN 'error'
          ELSE COALESCE(latest.status,'idle') END AS status,
        latest.id AS active_turn_id,latest.error AS error
        FROM threads t JOIN local_thread_state l ON l.thread_id=t.id
        JOIN thread_settings s ON s.thread_id=t.id
        LEFT JOIN thread_turns latest ON latest.id=(
          SELECT candidate.id FROM thread_turns candidate WHERE candidate.thread_id=t.id
          ORDER BY candidate.ordinal DESC LIMIT 1
        )
        WHERE t.id=? AND s.revision=t.current_settings_revision`)
      .get(id);
    if (!row) throw new Error("本地会话不存在");
    return row;
  }
  metadata(id: string) {
    const metadata = parseThreadMetadata(this.threadRow(id));
    metadata.pendingInputs = this.pendingInputs(id);
    return metadata;
  }
  private pendingInputs(threadId: string): LocalThread["pendingInputs"] {
    return this.db
      .prepare(`SELECT id,turn_id,text,parts,mode,state,step_number,reason FROM turn_inputs
        WHERE thread_id=? ORDER BY created_at,id`)
      .all(threadId)
      .map((row) => ({
        id: String(row.id),
        turnId: String(row.turn_id),
        text: String(row.text),
        ...(typeof row.parts === "string"
          ? { parts: JSON.parse(row.parts) as LocalThread["pendingInputs"][number]["parts"] }
          : {}),
        mode: String(row.mode) as LocalThread["pendingInputs"][number]["mode"],
        state: String(row.state) as LocalThread["pendingInputs"][number]["state"],
        ...(typeof row.step_number === "number" ? { stepNumber: row.step_number } : {}),
        ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
      }));
  }
  private read(id: string, leaf: string | undefined, paged: boolean): LocalThread {
    const row = this.threadRow(id);
    const weight = paged ? "length(CAST(i.content AS BLOB))" : "0";
    const path = this.db
      .prepare(`WITH RECURSIVE path(id,parent_id,sequence,depth,bytes) AS (
      SELECT i.id,i.parent_item_id,i.ordinal,1,${weight} FROM thread_items i WHERE i.thread_id=$thread AND i.id=$leaf
      UNION ALL SELECT i.id,i.parent_item_id,i.ordinal,p.depth+1,p.bytes+${weight} FROM path p
        JOIN thread_items i ON i.thread_id=$thread AND i.id=p.parent_id AND i.ordinal<p.sequence
        ${paged ? "WHERE p.depth<40 AND p.bytes+length(CAST(i.content AS BLOB))<=1048576" : ""}
    ) SELECT p.id,p.parent_id,i.content,i.turn_id,t.status,t.started_at,t.completed_at,t.duration_ms,
      (SELECT s.provider_id FROM turn_steps step JOIN thread_settings s
        ON s.thread_id=step.thread_id AND s.revision=step.settings_revision
        WHERE step.turn_id=t.id AND step.kind='model'
        ORDER BY step.attempt_epoch DESC,step.step_index DESC LIMIT 1) AS provider_id,
      (SELECT s.model FROM turn_steps step JOIN thread_settings s
        ON s.thread_id=step.thread_id AND s.revision=step.settings_revision
        WHERE step.turn_id=t.id AND step.kind='model'
        ORDER BY step.attempt_epoch DESC,step.step_index DESC LIMIT 1) AS model,
      (SELECT a.history_revision FROM turn_attempts a WHERE a.turn_id=t.id ORDER BY a.attempt_epoch DESC LIMIT 1)
        AS history_revision
      FROM path p CROSS JOIN thread_items i ON i.thread_id=$thread AND i.id=p.id
      LEFT JOIN thread_turns t ON t.id=i.turn_id ORDER BY p.sequence`)
      .all({ thread: id, leaf: leaf ?? row.selected_item_id ?? null });
    if (leaf && !path.length) throw new Error("本地历史消息不存在");
    const messages = path.map(readJournalMessage);
    return {
      ...parseThreadMetadata(row),
      pendingInputs: this.pendingInputs(id),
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
      SELECT s.id AS selected,c.id,c.parent_item_id AS parent_id,c.ordinal AS sequence,c.created_at,c.role
      FROM json_each($ids) j CROSS JOIN thread_items s ON s.thread_id=$thread AND s.id=j.value
      CROSS JOIN thread_items c ON c.thread_id=$thread AND c.parent_item_id IS s.parent_item_id
      WHERE EXISTS(SELECT 1 FROM thread_items x WHERE x.thread_id=$thread AND x.parent_item_id IS s.parent_item_id AND x.id!=s.id)
    ), tree(root,id,sequence) AS (
      SELECT id,id,sequence FROM siblings UNION ALL
      SELECT t.root,i.id,i.ordinal FROM tree t CROSS JOIN thread_items i ON i.thread_id=$thread AND i.parent_item_id=t.id AND i.ordinal>t.sequence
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

  save(thread: LocalThread, changePath = false, durationMs?: number, model?: string): string | null {
    const { messages } = thread;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const before = this.db.prepare("SELECT * FROM threads WHERE id=?").get(thread.id);
      this.db
        .prepare(`INSERT INTO threads(id,created_at,updated_at) VALUES(?,?,?)
          ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at`)
        .run(thread.id, before?.created_at ?? thread.updatedAt, thread.updatedAt);
      const currentModel =
        model ??
        this.db
          .prepare(`SELECT s.model FROM threads t JOIN thread_settings s
            ON s.thread_id=t.id AND s.revision=t.current_settings_revision WHERE t.id=?`)
          .get(thread.id)?.model;
      const settingsRevision = this.ensureThreadSettings(
        thread.id,
        thread,
        String(currentModel ?? ""),
        thread.updatedAt,
      );
      this.db
        .prepare(`INSERT INTO local_thread_state
          (thread_id,title,workspace,plugin_activations,client_capabilities,context_usage)
          VALUES($thread,$title,$workspace,$plugins,$capabilities,$usage)
          ON CONFLICT(thread_id) DO UPDATE SET
            title=excluded.title,workspace=excluded.workspace,
            plugin_activations=excluded.plugin_activations,client_capabilities=excluded.client_capabilities,
            context_usage=excluded.context_usage`)
        .run({
          thread: thread.id,
          title: thread.title,
          workspace: thread.workspace,
          plugins: JSON.stringify(thread.pluginActivations),
          capabilities: thread.clientCapabilities ? JSON.stringify(thread.clientCapabilities) : null,
          usage: thread.contextUsage ? JSON.stringify(thread.contextUsage) : null,
        });
      let startedAt: string | null = null;
      let newTurn = false;
      if (thread.turnId) {
        const existingTurn = this.db.prepare("SELECT * FROM thread_turns WHERE id=?").get(thread.turnId);
        const previousAttempt = existingTurn
          ? this.db
              .prepare("SELECT * FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch DESC LIMIT 1")
              .get(thread.turnId)
          : undefined;
        newTurn = !existingTurn;
        const ordinal = existingTurn ? Number(existingTurn.ordinal) : Number(before?.turn_sequence ?? 0) + 1;
        const terminal = !["running", "waiting"].includes(thread.status);
        const status = thread.status === "idle" ? "completed" : thread.status === "error" ? "failed" : thread.status;
        const row = this.db
          .prepare(
            `INSERT INTO thread_turns(id,thread_id,ordinal,status,started_at,completed_at,duration_ms,error)
             VALUES($turn,$thread,$ordinal,$status,$now,$end,CASE WHEN $end IS NOT NULL THEN coalesce($duration,0) END,$error)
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
            ordinal,
            status,
            now: thread.updatedAt,
            end: terminal ? thread.updatedAt : null,
            duration: durationMs ?? null,
            error: thread.error,
          });
        startedAt = String(row!.started_at);
        const continuation = previousAttempt?.status === "waiting" && status === "running";
        const historyMessageId =
          messages.at(-1)?.role === "assistant" && messages.at(-1)?.parts.length === 0
            ? (messages.at(-2)?.id ?? messages.at(-1)?.id ?? null)
            : (messages.at(-1)?.id ?? null);
        if (newTurn) {
          this.db.prepare("UPDATE threads SET turn_sequence=? WHERE id=?").run(ordinal, thread.id);
          this.db
            .prepare(`INSERT INTO turn_attempts
              (turn_id,attempt_epoch,thread_id,operation,history_item_id,history_revision,settings_revision,next_settings_revision,status,error,started_at,completed_at)
              VALUES(?,1,?,'internal',?,?,?,?, ?,?,?,?)`)
            .run(
              thread.turnId,
              thread.id,
              historyMessageId,
              Number(before?.history_revision ?? 0) + 1,
              settingsRevision,
              settingsRevision,
              status,
              thread.error,
              thread.updatedAt,
              terminal ? thread.updatedAt : null,
            );
        } else if (continuation && previousAttempt) {
          this.db
            .prepare(`UPDATE turn_attempts SET status='completed',completed_at=?,error=NULL
              WHERE turn_id=? AND attempt_epoch=? AND status='waiting'`)
            .run(thread.updatedAt, thread.turnId, Number(previousAttempt.attempt_epoch));
          this.db
            .prepare(`INSERT INTO turn_attempts
              (turn_id,attempt_epoch,thread_id,operation,history_item_id,history_revision,settings_revision,next_settings_revision,status,started_at)
              VALUES(?,?,?,'tool-continuation',?,?,?,?,'running',?)`)
            .run(
              thread.turnId,
              Number(previousAttempt.attempt_epoch) + 1,
              thread.id,
              historyMessageId,
              Number(before?.history_revision ?? 0),
              Number(previousAttempt.next_settings_revision),
              Number(previousAttempt.next_settings_revision),
              thread.updatedAt,
            );
        } else if (previousAttempt) {
          this.db
            .prepare(`UPDATE turn_attempts SET status=?,error=?,completed_at=COALESCE(completed_at,?)
              WHERE turn_id=? AND attempt_epoch=?`)
            .run(
              status,
              thread.error,
              terminal ? thread.updatedAt : null,
              thread.turnId,
              Number(previousAttempt.attempt_epoch),
            );
        }
      }
      const oldLeaf = before?.selected_item_id as string | null;
      // A detached fork owns its snapshot. For existing items the original Turn binding wins on every save.
      const turnMessage =
        "json_remove($message, '$.metadata.startedAt', '$.metadata.completedAt', '$.metadata.durationMs')";
      const insert = this.db.prepare(
        `INSERT INTO thread_items(thread_id,id,ordinal,turn_id,feedback_turn_id,feedback_provider_id,feedback_model,role,content,status,parent_item_id,branch_index,created_at,updated_at)
         VALUES($thread,$id,$ordinal,$turn,$feedbackTurn,$feedbackProvider,$feedbackModel,$role,CASE WHEN $turn IS NULL THEN $message ELSE ${turnMessage} END,$status,$parent,$branch,$created,$created)
         ON CONFLICT(thread_id,id) DO UPDATE SET
           content=CASE WHEN thread_items.turn_id IS NULL THEN $message ELSE ${turnMessage} END,
           status=excluded.status,revision=thread_items.revision+1,updated_at=excluded.updated_at
         WHERE thread_items.parent_item_id IS excluded.parent_item_id
           AND (thread_items.content IS NOT excluded.content OR thread_items.status IS NOT excluded.status)`,
      );
      const feedbackSettings = this.db.prepare(`SELECT s.provider_id,s.model
        FROM turn_steps p JOIN thread_settings s
          ON s.thread_id=p.thread_id AND s.revision=p.settings_revision
        WHERE p.turn_id=? AND p.kind='model'
        ORDER BY p.attempt_epoch DESC,p.step_index DESC LIMIT 1`);
      let seq = Number(
        this.db.prepare("SELECT COALESCE(MAX(ordinal),0) AS seq FROM thread_items WHERE thread_id=?").get(thread.id)
          ?.seq,
      );
      const first = changePath || !oldLeaf ? 0 : messages.findLastIndex((m) => m.id === oldLeaf);
      if (first < 0) throw new Error("local rollout history is not append-only");
      for (let index = first; index < messages.length; index++) {
        const message = messages[index]!;
        const sourceTurnId = thread.turnId ? null : feedbackTurnId(message);
        const sourceSettings = sourceTurnId ? feedbackSettings.get(sourceTurnId) : undefined;
        const attribution =
          sourceTurnId && typeof sourceSettings?.provider_id === "string" && typeof sourceSettings.model === "string"
            ? { turnId: sourceTurnId, providerId: sourceSettings.provider_id, model: sourceSettings.model }
            : null;
        const parent = messages[index - 1]?.id ?? null;
        const existing = this.db
          .prepare("SELECT ordinal,branch_index,parent_item_id FROM thread_items WHERE thread_id=? AND id=?")
          .get(thread.id, message.id);
        if (existing && existing.parent_item_id !== parent) throw new Error("local rollout history is not append-only");
        const branch = existing
          ? Number(existing.branch_index)
          : Number(
              this.db
                .prepare(`SELECT COALESCE(max(branch_index),-1)+1 AS branch FROM thread_items
                  WHERE thread_id=? AND parent_item_id IS ?`)
                .get(thread.id, parent)?.branch ?? 0,
            );
        if (
          !insert.run({
            thread: thread.id,
            id: message.id,
            ordinal: existing ? Number(existing.ordinal) : ++seq,
            turn: thread.turnId,
            feedbackTurn: attribution?.turnId ?? null,
            feedbackProvider: attribution?.providerId ?? null,
            feedbackModel: attribution?.model ?? null,
            role: message.role,
            message: JSON.stringify(message),
            status:
              thread.status === "running" && message.role === "assistant"
                ? "streaming"
                : thread.status === "error"
                  ? "failed"
                  : "ok",
            parent,
            branch,
            created: thread.updatedAt,
          }).changes &&
          !existing
        )
          throw new Error("local rollout history is not append-only");
      }
      const selectedItemId = messages.at(-1)?.id ?? null;
      this.db
        .prepare(
          `UPDATE threads SET item_sequence=?,selected_item_id=?,history_revision=history_revision+?,updated_at=? WHERE id=?`,
        )
        .run(seq, selectedItemId, newTurn || changePath ? 1 : 0, thread.updatedAt, thread.id);
      const input = messages.findLast((message) => message.role === "user")?.id ?? null;
      const output = messages.at(-1)?.role === "assistant" ? messages.at(-1)!.id : null;
      if (thread.turnId)
        this.db
          .prepare("UPDATE thread_turns SET input_item_id=COALESCE(input_item_id,?),output_item_id=? WHERE id=?")
          .run(input, output, thread.turnId);
      const inputIds = thread.pendingInputs.map((input) => input.id);
      if (thread.turnId) {
        for (const pending of thread.pendingInputs) {
          this.db
            .prepare(`INSERT INTO turn_inputs
              (turn_id,id,thread_id,mode,text,parts,state,step_number,reason,created_at,updated_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(turn_id,id) DO UPDATE SET state=excluded.state,step_number=excluded.step_number,
                reason=excluded.reason,updated_at=excluded.updated_at`)
            .run(
              pending.turnId,
              pending.id,
              thread.id,
              pending.mode,
              pending.text,
              pending.parts ? JSON.stringify(pending.parts) : null,
              pending.state,
              pending.stepNumber ?? null,
              pending.reason ?? null,
              thread.updatedAt,
              thread.updatedAt,
            );
        }
        this.db
          .prepare("DELETE FROM turn_inputs WHERE thread_id=? AND id NOT IN (SELECT value FROM json_each(?))")
          .run(thread.id, JSON.stringify(inputIds));
      }
      if (changePath) this.db.prepare("DELETE FROM context_checkpoints WHERE thread_id=?").run(thread.id);
      if (changePath) thread.branches = this.branches(thread.id, messages);
      const last = messages.at(-1);
      if (thread.turnId && thread.status !== "running" && last?.role === "assistant") {
        // Publish the same committed assistant message that a reopened thread uses for continuation.
        const item = this.db
          .prepare(`SELECT i.content,i.turn_id,t.status,t.started_at,t.completed_at,t.duration_ms,
            (SELECT s.provider_id FROM turn_steps step JOIN thread_settings s
              ON s.thread_id=step.thread_id AND s.revision=step.settings_revision
              WHERE step.turn_id=t.id AND step.kind='model'
              ORDER BY step.attempt_epoch DESC,step.step_index DESC LIMIT 1) AS provider_id,
            (SELECT s.model FROM turn_steps step JOIN thread_settings s
              ON s.thread_id=step.thread_id AND s.revision=step.settings_revision
              WHERE step.turn_id=t.id AND step.kind='model'
              ORDER BY step.attempt_epoch DESC,step.step_index DESC LIMIT 1) AS model,
            (SELECT a.history_revision FROM turn_attempts a WHERE a.turn_id=t.id ORDER BY a.attempt_epoch DESC LIMIT 1)
              AS history_revision
            FROM thread_items i JOIN thread_turns t ON t.id=i.turn_id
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
      .prepare("SELECT revision, covered_item_id, state_json FROM context_checkpoints WHERE thread_id=?")
      .get(threadId);
    if (!row) return null;
    const state = parseCheckpointState(JSON.parse(String(row.state_json)));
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
          `INSERT INTO context_checkpoints
           (thread_id,revision,covered_item_id,state_json,estimated_tokens,created_at,updated_at)
           VALUES(?,1,?,?,?,?,?)`,
        )
        .run(
          threadId,
          checkpoint.coveredThroughMessageId,
          JSON.stringify(checkpoint.state),
          checkpoint.estimatedTokens,
          now,
          now,
        );
      return;
    }
    const result = this.db
      .prepare(
        `UPDATE context_checkpoints
         SET revision=?, covered_item_id=?, state_json=?, estimated_tokens=?, updated_at=?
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
    const existing = this.db.prepare("SELECT snapshot_json FROM turn_plugin_snapshots WHERE turn_id=?").get(turnId);
    if (existing) {
      const current = normalizePersistedTurnPluginSnapshot(
        JSON.parse(String(existing.snapshot_json)) as PersistedTurnPluginSnapshot,
      );
      if (JSON.stringify(current) !== value) throw new Error("local turn plugin snapshot is immutable");
      return;
    }
    this.db
      .prepare(
        `INSERT INTO turn_plugin_snapshots(turn_id,snapshot_json,created_at)
         VALUES(?,?,?)`,
      )
      .run(turnId, value, new Date().toISOString());
  }

  getPluginSnapshot(turnId: string): PersistedTurnPluginSnapshot | null {
    const row = this.db.prepare("SELECT snapshot_json FROM turn_plugin_snapshots WHERE turn_id=?").get(turnId);
    return row
      ? normalizePersistedTurnPluginSnapshot(JSON.parse(String(row.snapshot_json)) as PersistedTurnPluginSnapshot)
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
