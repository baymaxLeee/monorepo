import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { COMPACTION_STATE_VERSION, type ResolvedTurnPluginSnapshot } from "@repo/agent-runtime";
import { afterEach, expect, it } from "vitest";

import type { LocalThread } from "../contracts/bridge.generated";
import { LocalJournal } from "../electron/runtime/journal";

const directories: string[] = [];
const removeListIndexes = "DROP INDEX threads_recent; DROP INDEX threads_project_recent; DROP INDEX items_by_parent;";

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function thread(id: string, title: string): LocalThread {
  return {
    id,
    mode: "local",
    title,
    workspace: "/project",
    providerId: "provider",
    reasoningEffort: "medium",
    approvalPolicy: "on-request",
    permissionProfile: ":workspace",
    pluginActivations: [],
    status: "idle",
    turnId: "33333333-3333-4333-8333-333333333333",
    error: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    pendingInputs: [],
    contextUsage: null,
    messages: [{ id: `${id}-message`, role: "user", parts: [{ type: "text", text: title }] }],
    branches: [],
    historyCursor: null,
  };
}

function replaceMetadata(directory: string, id: string, update: (value: Record<string, unknown>) => void): void {
  const database = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  const row = database.prepare("SELECT metadata FROM threads WHERE id=?").get(id);
  if (!row) throw new Error("missing test thread");
  const metadata = JSON.parse(String(row.metadata)) as Record<string, unknown>;
  update(metadata);
  database.prepare("UPDATE threads SET metadata=? WHERE id=?").run(JSON.stringify(metadata), id);
  database.close();
}

function pluginSnapshot(): ResolvedTurnPluginSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: "snapshot-1",
    snapshotDigest: `sha256:${"1".repeat(64)}`,
    plugins: [],
    connectionGrants: [
      {
        pluginId: "knowledge@platform",
        serverName: "knowledge",
        headers: { Authorization: "Bearer secret" },
      },
    ],
  };
}

it("persists one append-only thread rollout in the kernel database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-journal-"));
  directories.push(directory);
  const id = "11111111-1111-4111-8111-111111111111";
  const journal = new LocalJournal(directory);
  const value = thread(id, "first");
  journal.save(value);

  const database = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
  expect(tables).toContain("thread_turns");
  expect(tables).not.toContain("turns");
  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(8);
  database.close();
  value.messages.push({ id: `${id}-assistant`, role: "assistant", parts: [{ type: "text", text: "done" }] });
  journal.save(value);

  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect(journal.list().items).toHaveLength(1);
  expect(journal.get(id).messages).toHaveLength(2);
  expect(() => journal.save({ ...value, messages: value.messages.slice(1) })).toThrow("append-only");
  journal.close();

  const reopened = new LocalJournal(directory);
  expect(reopened.get(id).messages[1]?.parts).toEqual([{ type: "text", text: "done" }]);
  reopened.remove(id);
  expect(() => reopened.get(id)).toThrow("本地会话不存在");
  reopened.close();
});

it("hydrates authoritative Turn timing and preserves feedback attribution in a fork", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-turn-projection-"));
  directories.push(directory);
  const sourceId = "77777777-7777-4777-8777-777777777777";
  const value = thread(sourceId, "timing");
  value.status = "running";
  value.updatedAt = "2026-01-01T00:00:00.000Z";
  const journal = new LocalJournal(directory);
  journal.save(value);
  journal.recordTurnModel(value.turnId!, "provider", "m".repeat(200));
  value.messages.push({ id: "assistant", role: "assistant", parts: [{ type: "text", text: "done" }] });
  value.status = "idle";
  value.updatedAt = "2026-01-01T00:00:05.000Z";
  journal.save(value, false, 4321);
  value.updatedAt = "2026-01-01T00:01:00.000Z";
  journal.save(value);

  const hydrated = journal.get(sourceId);
  expect(hydrated.messages.at(-1)?.metadata).toMatchObject({
    runId: value.turnId,
    providerId: "provider",
    model: "m".repeat(200),
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    durationMs: 4321,
  });
  expect(journal.getFeedbackTarget(sourceId, "assistant")).toEqual({
    turn_id: value.turnId,
    provider_id: "provider",
    model: "m".repeat(200),
  });

  const fork = { ...thread("fork", "fork"), turnId: null, messages: hydrated.messages };
  journal.save(fork);
  expect(journal.getFeedbackTarget(fork.id, "assistant")).toEqual({
    turn_id: value.turnId,
    provider_id: "provider",
    model: "m".repeat(200),
  });
  value.messages = hydrated.messages;
  journal.save(value);
  const database = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  const stored = database.prepare("SELECT value FROM items WHERE thread_id=? AND id=?").get(sourceId, "assistant");
  expect(JSON.parse(String(stored?.value)).metadata).not.toHaveProperty("startedAt");
  expect(JSON.parse(String(stored?.value)).metadata).not.toHaveProperty("completedAt");
  expect(JSON.parse(String(stored?.value)).metadata).not.toHaveProperty("durationMs");
  database.close();
  journal.remove(sourceId);
  expect(journal.get(fork.id).messages.at(-1)?.metadata).toEqual(hydrated.messages.at(-1)?.metadata);
  journal.close();
});

it("preserves the settings of a waiting version five Turn before its thread defaults change", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-settings-migration-"));
  directories.push(directory);
  const value = thread("old-thread", "approval");
  value.status = "waiting";
  const journal = new LocalJournal(directory);
  journal.save(value);
  journal.close();
  const db = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  db.exec(removeListIndexes);
  db.exec("ALTER TABLE thread_turns DROP COLUMN settings; PRAGMA user_version=5");
  db.close();

  const migrated = new LocalJournal(directory);
  try {
    migrated.save({ ...value, approvalPolicy: "never", providerId: "new" });
    expect(migrated.turnSettings(value.turnId!)).toEqual({
      providerId: "provider",
      reasoningEffort: "medium",
      approvalPolicy: "on-request",
      permissionProfile: ":workspace",
    });
  } finally {
    migrated.close();
  }
});

it("migrates version three timing to the Turn and keeps a detached fork readable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-timing-migration-"));
  directories.push(directory);
  const value = thread("original", "timing");
  value.status = "running";
  const journal = new LocalJournal(directory);
  journal.save(value);
  journal.recordTurnModel(value.turnId!, "provider", "model");
  value.status = "idle";
  value.updatedAt = "2026-01-01T00:00:09.000Z";
  value.messages.push({ id: "reply", role: "assistant", parts: [{ type: "text", text: "done" }] });
  journal.save(value);
  journal.save({ ...value, id: "fork", turnId: null });
  journal.close();

  const db = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  db.exec(removeListIndexes);
  db.exec(`ALTER TABLE thread_turns DROP COLUMN settings; ALTER TABLE thread_turns DROP COLUMN duration_ms; ALTER TABLE thread_turns RENAME COLUMN started_at TO created_at;
    ALTER TABLE thread_turns RENAME COLUMN completed_at TO finished_at;
    CREATE INDEX thread_turns_thread_created ON thread_turns(thread_id, created_at);
    UPDATE items SET value=json_set(json_remove(value,'$.metadata.completedAt','$.metadata.durationMs'),
      '$.metadata.startedAt','2026-01-01T00:00:00.000Z','$.metadata.finishedAt','2026-01-01T00:00:09.000Z')
      WHERE id='reply';
    PRAGMA user_version=3`);
  db.close();

  const migrated = new LocalJournal(directory);
  try {
    const expected = { startedAt: "2026-01-01T00:00:00.000Z", completedAt: value.updatedAt, durationMs: 9000 };
    expect(migrated.get(value.id).messages.at(-1)?.metadata).toMatchObject(expected);
    migrated.remove(value.id);
    const snapshot = migrated.get("fork").messages.at(-1)?.metadata;
    expect(snapshot).toMatchObject(expected);
    expect(snapshot).not.toHaveProperty("finishedAt");
  } finally {
    migrated.close();
  }
});

it("preserves a version two transcript when migrating it to selectable history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-history-migration-"));
  directories.push(directory);
  const value = thread("legacy", "history");
  value.messages.push({ id: "reply", role: "assistant", parts: [{ type: "text", text: "answer" }] });
  const journal = new LocalJournal(directory);
  journal.save(value);
  journal.close();

  const db = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  db.exec(removeListIndexes);
  db.exec(
    "ALTER TABLE thread_turns DROP COLUMN settings; ALTER TABLE thread_turns DROP COLUMN duration_ms; ALTER TABLE thread_turns RENAME COLUMN started_at TO created_at; ALTER TABLE thread_turns RENAME COLUMN completed_at TO finished_at; CREATE INDEX thread_turns_thread_created ON thread_turns(thread_id, created_at); ALTER TABLE items DROP COLUMN parent_id; ALTER TABLE items DROP COLUMN created_at; ALTER TABLE threads DROP COLUMN leaf_id; PRAGMA user_version=2",
  );
  db.close();
  const migrated = new LocalJournal(directory);
  try {
    expect(migrated.get(value.id).messages).toEqual(value.messages);
    expect(migrated.get(value.id).branches).toEqual([]);
  } finally {
    migrated.close();
  }
});

it("installs context checkpoints with revision fencing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-checkpoint-"));
  directories.push(directory);
  const id = "22222222-2222-4222-8222-222222222222";
  const journal = new LocalJournal(directory);
  journal.save(thread(id, "context"));
  journal.saveCheckpoint(id, {
    expectedRevision: null,
    coveredThroughMessageId: `${id}-message`,
    state: { version: COMPACTION_STATE_VERSION, summary: "durable facts" },
    estimatedTokens: 4,
  });
  expect(journal.getCheckpoint(id)).toMatchObject({ revision: 1, state: { summary: "durable facts" } });
  expect(() =>
    journal.saveCheckpoint(id, {
      expectedRevision: 0,
      coveredThroughMessageId: `${id}-message`,
      state: { version: COMPACTION_STATE_VERSION, summary: "stale" },
      estimatedTokens: 1,
    }),
  ).toThrow("revision conflict");
  const step = {
    version: "step-compaction-v2" as const,
    assistantId: "assistant",
    toolCallIds: ["read-1"],
    compacted: { version: COMPACTION_STATE_VERSION, summary: "step evidence" },
  };
  journal.saveCheckpoint(id, {
    expectedRevision: 1,
    coveredThroughMessageId: `${id}-message`,
    state: step,
    estimatedTokens: 4,
  });
  journal.close();
  const reopened = new LocalJournal(directory);
  try {
    expect(reopened.getCheckpoint(id)).toMatchObject({ revision: 2, state: step });
  } finally {
    reopened.close();
  }
});

it("deletes partial-tail checkpoints when installing the replacement-only context contract", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-checkpoint-reset-"));
  directories.push(directory);
  const id = "33333333-3333-4333-8333-333333333333";
  const journal = new LocalJournal(directory);
  journal.save(thread(id, "context-reset"));
  journal.saveCheckpoint(id, {
    expectedRevision: null,
    coveredThroughMessageId: `${id}-message`,
    state: { version: COMPACTION_STATE_VERSION, summary: "old replacement" },
    estimatedTokens: 4,
  });
  journal.close();

  const database = new DatabaseSync(join(directory, "runtime-v2.sqlite"));
  database.exec(removeListIndexes);
  database.exec("PRAGMA user_version=6");
  database.close();

  const rebuilt = new LocalJournal(directory);
  try {
    expect(rebuilt.getCheckpoint(id)).toBeNull();
    rebuilt.saveCheckpoint(id, {
      expectedRevision: null,
      coveredThroughMessageId: `${id}-message`,
      state: { version: COMPACTION_STATE_VERSION, summary: "new replacement" },
      estimatedTokens: 4,
    });
    expect(rebuilt.getCheckpoint(id)?.revision).toBe(1);
  } finally {
    rebuilt.close();
  }
});

it("persists context usage and treats missing legacy usage as unknown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-context-usage-"));
  directories.push(directory);
  const id = "66666666-6666-4666-8666-666666666666";
  const journal = new LocalJournal(directory);
  const value = thread(id, "usage");
  value.contextUsage = {
    contextWindow: 128_000,
    autoCompactAt: 89_600,
    usedTokens: 42_000,
    estimated: false,
    compacted: true,
    categories: [{ id: "conversation", tokens: 42_000 }],
  };
  journal.save(value);

  expect(journal.get(id).contextUsage).toEqual(value.contextUsage);
  journal.close();

  replaceMetadata(directory, id, (metadata) => {
    delete metadata.contextUsage;
  });
  const legacy = new LocalJournal(directory);
  expect(legacy.get(id).contextUsage).toBeNull();
  legacy.close();
});

it("rejects legacy or incomplete execution policy metadata without migration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-policy-metadata-"));
  directories.push(directory);
  const id = "55555555-5555-4555-8555-555555555555";
  const journal = new LocalJournal(directory);
  journal.save(thread(id, "policy"));
  journal.close();

  replaceMetadata(directory, id, (metadata) => {
    delete metadata.approvalPolicy;
    metadata.approvalMode = "auto";
  });
  const legacy = new LocalJournal(directory);
  expect(() => legacy.get(id)).toThrow("已移除的 approvalMode");
  legacy.close();

  replaceMetadata(directory, id, (metadata) => {
    delete metadata.approvalMode;
    metadata.approvalPolicy = "on-request";
    delete metadata.permissionProfile;
  });
  const incomplete = new LocalJournal(directory);
  expect(() => incomplete.get(id)).toThrow("permissionProfile");
  incomplete.close();
});

it("persists an immutable Turn plugin snapshot without connection grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-plugin-snapshot-"));
  directories.push(directory);
  const id = "44444444-4444-4444-8444-444444444444";
  const journal = new LocalJournal(directory);
  const value = thread(id, "plugins");
  journal.save(value);
  const snapshot = pluginSnapshot();

  journal.savePluginSnapshot(value.turnId!, snapshot);
  journal.savePluginSnapshot(value.turnId!, snapshot);

  const persisted = journal.getPluginSnapshot(value.turnId!);
  expect(persisted).toMatchObject({ snapshotId: "snapshot-1", snapshotDigest: snapshot.snapshotDigest });
  expect(JSON.stringify(persisted)).not.toContain("Authorization");
  expect(JSON.stringify(persisted)).not.toContain("Bearer secret");
  expect(() =>
    journal.savePluginSnapshot(value.turnId!, {
      ...snapshot,
      snapshotId: "snapshot-2",
      snapshotDigest: `sha256:${"2".repeat(64)}`,
    }),
  ).toThrow("immutable");
  journal.close();
});

it("pages recent thread summaries with tied timestamps and scopes each project before limiting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thread-list-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  try {
    for (let i = 0; i < 86; i++) {
      const value = thread(String(i).padStart(3, "0"), "title");
      value.workspace = i % 2 ? "/a" : "/b";
      value.turnId = null;
      journal.save(value);
    }
    const first = journal.list();
    expect(first.items).toHaveLength(40);
    expect(Object.keys(first.items[0]!).sort()).toEqual(["id", "title", "updatedAt", "workspace"]);
    const second = journal.list({ cursor: first.nextCursor! });
    const last = journal.list({ cursor: second.nextCursor! });
    expect(last.nextCursor).toBeNull();
    expect([...first.items, ...second.items, ...last.items].map((row) => row.id)).toEqual(
      Array.from({ length: 86 }, (_, i) => String(85 - i).padStart(3, "0")),
    );
    expect(journal.list({ workspace: "/a" }).items.map((row) => row.id)).toEqual(["085", "083", "081", "079", "077"]);
    expect(journal.projects()).toEqual(["/a", "/b"]);
  } finally {
    journal.close();
  }
});

it("pages the selected ancestry by message count and UTF-8 bytes with an inclusive scoped cursor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-pages-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  try {
    const value = thread("history", "history");
    value.messages = Array.from({ length: 91 }, (_, i) => ({
      id: String(i),
      role: "user",
      parts: [{ type: "text", text: String(i) }],
    }));
    journal.save(value);
    const newest = journal.page(value.id);
    expect(newest.messages).toEqual(value.messages.slice(-40));
    const middle = journal.page(value.id, newest.historyCursor!);
    expect(middle.messages).toEqual(value.messages.slice(11, 51));
    expect(journal.page(value.id, middle.historyCursor!).historyCursor).toBeNull();
    expect(journal.get(value.id).messages).toHaveLength(91);
    value.messages.push({ id: "large", role: "user", parts: [{ type: "text", text: "界".repeat(360000) }] });
    journal.save(value);
    expect(journal.page(value.id).messages).toEqual(value.messages.slice(-1));
    expect(journal.page(value.id).historyCursor).toBe("90");
    expect(journal.page(value.id, newest.historyCursor!).messages).toEqual(middle.messages);
    expect(journal.metadata(value.id)).not.toHaveProperty("messages");
    expect(() => journal.page(value.id, "foreign")).toThrow();
  } finally {
    journal.close();
  }
});
