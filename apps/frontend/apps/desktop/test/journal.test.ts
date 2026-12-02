import { readFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { COMPACTION_STATE_VERSION, type ResolvedTurnPluginSnapshot } from "@repo/agent-runtime";
import { afterEach, expect, it } from "vitest";

import type { LocalThread } from "../contracts/bridge.generated";
import { LocalJournal, localRuntimeDigest } from "../electron/runtime/journal";

const directories: string[] = [];
const runtimePersistenceCore = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../schemas/runtime/persistence-core.json"), "utf8"),
) as Record<string, string[]>;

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
    authorizationMode: "ask-for-approval",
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

function clearContextUsage(directory: string, id: string): void {
  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  database.prepare("UPDATE local_thread_state SET context_usage=NULL WHERE thread_id=?").run(id);
  database.close();
}

function corruptAuthorizationMode(directory: string, id: string, authorizationMode: string): void {
  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  database.exec("PRAGMA ignore_check_constraints=ON");
  database
    .prepare(
      `UPDATE thread_settings SET authorization_mode=?
       WHERE thread_id=? AND revision=(SELECT max(revision) FROM thread_settings WHERE thread_id=?)`,
    )
    .run(authorizationMode, id, id);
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

function captureLocalModelStep(journal: LocalJournal, value: LocalThread, model: string): void {
  const turnId = value.turnId;
  if (!turnId) throw new Error("test Turn is missing");
  const binding = journal.recoveryBinding(turnId);
  const instructions = "instructions";
  const providerBinding = {
    id: value.providerId,
    model,
    baseUrl: "desktop-relay://inference",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImageInput: true,
    providerKind: "desktop_relay",
  };
  journal.persistRecoveryBoundary(turnId, {
    historyMessageId: binding.historyMessageId,
    historyRevision: binding.historyRevision,
    historyDigest: localRuntimeDigest(value.messages),
    instructionDigest: localRuntimeDigest(instructions),
    toolCatalogDigest: localRuntimeDigest([]),
    workspaceDigest: localRuntimeDigest(value.workspace),
    compactorVersion: "runtime-context-projection-v2",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 3,
      execution: {
        operation: binding.operation,
        assistantMessageId: "assistant",
        reasoningEffort: value.reasoningEffort,
        authorizationMode: value.authorizationMode,
        pluginActivations: [],
        skills: [],
        generateTitle: false,
        activeSkillName: null,
        instructions,
        providerBinding,
      },
    },
  });
  const target = journal.activeTurnSettingsTarget(turnId);
  if (!target) throw new Error("test Turn settings target is missing");
  const step = journal.captureStep(target, {
    reasoningEffort: value.reasoningEffort,
    authorizationMode: value.authorizationMode,
    instructions,
    providerBinding,
  });
  journal.finishStep(turnId, step);
}

it("persists one append-only thread rollout in the kernel database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-journal-"));
  directories.push(directory);
  const id = "11111111-1111-4111-8111-111111111111";
  const journal = new LocalJournal(directory);
  const value = thread(id, "first");
  journal.save(value);

  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
  expect(tables).toContain("thread_turns");
  expect(tables).not.toContain("turns");
  expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(12);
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

it("keeps immutable item versions behind the current tree projection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-item-versions-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("item-versions", "first");
  journal.save(value);
  value.messages[0] = { ...value.messages[0]!, parts: [{ type: "text", text: "second" }] };
  value.updatedAt = "2026-01-01T00:00:01.000Z";
  journal.save(value);
  journal.save(value);

  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  try {
    const versions = database
      .prepare(`SELECT revision,json_extract(content,'$.parts[0].text') AS text
        FROM thread_item_versions WHERE thread_id=? AND item_id=? ORDER BY revision`)
      .all(value.id, value.messages[0]!.id);
    expect(versions).toEqual([
      { revision: 1, text: "first" },
      { revision: 2, text: "second" },
    ]);
    const triggers = database
      .prepare(`SELECT name,sql FROM sqlite_master
        WHERE type='trigger' AND tbl_name='thread_items' ORDER BY name`)
      .all();
    for (const trigger of triggers) database.exec(`DROP TRIGGER ${String(trigger.name)}`);
    database
      .prepare("UPDATE thread_items SET content=?,status='failed' WHERE thread_id=? AND id=?")
      .run(JSON.stringify({ version: 2, parts: [{ type: "text", text: "corrupt" }] }), value.id, value.messages[0]!.id);
    for (const trigger of triggers) database.exec(String(trigger.sql));

    expect(journal.rebuildItemProjection(value.id, value.messages[0]!.id)).toBe(true);
    expect(journal.rebuildItemProjection(value.id, value.messages[0]!.id)).toBe(false);
    expect(
      database
        .prepare(`SELECT revision,status,json_extract(content,'$.parts[0].text') AS text
          FROM thread_items WHERE thread_id=? AND id=?`)
        .get(value.id, value.messages[0]!.id),
    ).toEqual({ revision: 2, status: "ok", text: "second" });
    expect(
      database
        .prepare("SELECT count(*) AS count FROM thread_item_versions WHERE thread_id=? AND item_id=?")
        .get(value.id, value.messages[0]!.id)?.count,
    ).toBe(2);
  } finally {
    database.close();
    journal.close();
  }
});

it("freezes every model step and fences unconfirmed local tool effects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-recovery-ledger-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("recovery-ledger", "run");
  value.status = "running";
  journal.save(value, false, undefined, "model");
  const binding = journal.recoveryBinding(value.turnId!);
  const instructions = "instructions";
  const providerBinding = {
    id: "provider",
    model: "model",
    baseUrl: "desktop-relay://inference",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImageInput: true,
    providerKind: "desktop_relay",
  };
  journal.persistRecoveryBoundary(value.turnId!, {
    historyMessageId: binding.historyMessageId,
    historyRevision: binding.historyRevision,
    historyDigest: localRuntimeDigest(value.messages),
    instructionDigest: localRuntimeDigest(instructions),
    toolCatalogDigest: localRuntimeDigest(["write_file"]),
    workspaceDigest: localRuntimeDigest(value.workspace),
    compactorVersion: "runtime-context-projection-v2",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 3,
      execution: {
        operation: binding.operation,
        assistantMessageId: "assistant",
        reasoningEffort: value.reasoningEffort,
        authorizationMode: value.authorizationMode,
        pluginActivations: [],
        skills: [],
        generateTitle: false,
        activeSkillName: null,
        instructions,
        providerBinding,
      },
    },
  });
  const stepTarget = journal.activeTurnSettingsTarget(value.turnId!);
  expect(stepTarget).not.toBeNull();
  const step = journal.captureStep(stepTarget!, {
    reasoningEffort: value.reasoningEffort,
    authorizationMode: value.authorizationMode,
    instructions,
    providerBinding,
  });
  expect(step).toBe(0);
  journal.finishStep(value.turnId!, step);

  const effects = journal.toolEffectJournal(value.turnId!);
  await expect(effects.claim({ toolCallId: "call-1", toolName: "write_file", input: { path: "a" } })).resolves.toEqual({
    state: "execute",
  });
  await effects.settle({ toolCallId: "call-1", status: "completed", output: { ok: true }, durationMs: 1 });
  await expect(effects.claim({ toolCallId: "call-1", toolName: "write_file", input: { path: "a" } })).resolves.toEqual({
    state: "replay",
    output: { ok: true },
  });
  await effects.claim({ toolCallId: "call-2", toolName: "write_file", input: { path: "b" } });

  expect(journal.claimStartupRecoveries()).toEqual({
    recover: [],
    interrupt: [
      {
        threadId: value.id,
        error: "应用退出时存在未确认的工具副作用，已阻止自动重放",
      },
    ],
  });
  journal.close();
});

it("implements the host-neutral Runtime persistence core", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-core-schema-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  journal.close();
  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  try {
    for (const [table, required] of Object.entries(runtimePersistenceCore)) {
      const columns = database
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name));
      expect(columns, table).toEqual(expect.arrayContaining([...required]));
    }
    const turnColumns = database
      .prepare("PRAGMA table_info(thread_turns)")
      .all()
      .map((row) => String(row.name));
    expect(turnColumns).not.toContain("provider_id");
    expect(turnColumns).not.toContain("model");
    const stepForeignKeys = database.prepare("PRAGMA foreign_key_list(turn_steps)").all();
    expect(stepForeignKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "thread_settings", from: "settings_revision", to: "revision" }),
        expect.objectContaining({ table: "thread_turns", from: "thread_id", to: "thread_id" }),
      ]),
    );
    expect(database.prepare("PRAGMA foreign_key_list(threads)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "thread_settings", from: "current_settings_revision", to: "revision" }),
      ]),
    );
    expect(database.prepare("PRAGMA foreign_key_list(turn_attempts)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "thread_settings", from: "settings_revision", to: "revision" }),
        expect.objectContaining({ table: "thread_settings", from: "next_settings_revision", to: "revision" }),
      ]),
    );
  } finally {
    database.close();
  }
});

it("keeps current Thread settings separate from the settings frozen by an active Turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-settings-owner-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("settings-owner", "owner");
  value.status = "running";
  journal.save(value);
  expect(journal.turnSettings(value.turnId!)).toMatchObject({ authorizationMode: "ask-for-approval" });

  value.authorizationMode = "full-access";
  value.updatedAt = "2026-01-01T00:00:01.000Z";
  journal.save(value);
  expect(journal.settingsRevision(value.id)).toBe(2);
  expect(journal.metadata(value.id).authorizationMode).toBe("full-access");
  expect(journal.turnSettings(value.turnId!).authorizationMode).toBe("ask-for-approval");

  journal.save(value);
  expect(journal.settingsRevision(value.id)).toBe(2);
  journal.close();
});

it("keeps active next-step settings independent from future Thread settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-divergent-settings-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("divergent-settings", "settings");
  value.status = "running";
  journal.save(value, false, undefined, "initial-model");

  const binding = journal.recoveryBinding(value.turnId!);
  const providerBinding = {
    id: value.providerId,
    model: "initial-model",
    baseUrl: "desktop-relay://inference",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImageInput: true,
    providerKind: "desktop_relay",
  };
  journal.persistRecoveryBoundary(value.turnId!, {
    historyMessageId: binding.historyMessageId,
    historyRevision: binding.historyRevision,
    historyDigest: localRuntimeDigest(value.messages),
    instructionDigest: localRuntimeDigest("instructions"),
    toolCatalogDigest: localRuntimeDigest([]),
    workspaceDigest: localRuntimeDigest(value.workspace),
    compactorVersion: "runtime-context-projection-v2",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 3,
      execution: {
        operation: binding.operation,
        assistantMessageId: "assistant",
        reasoningEffort: value.reasoningEffort,
        authorizationMode: value.authorizationMode,
        pluginActivations: [],
        skills: [],
        generateTitle: false,
        activeSkillName: null,
        instructions: "instructions",
        providerBinding,
      },
    },
  });

  value.authorizationMode = "full-access";
  value.updatedAt = "2026-01-01T00:00:01.000Z";
  journal.save(value);
  const activeTarget = journal.activeTurnSettingsTarget(value.turnId!);
  expect(activeTarget).not.toBeNull();
  expect(
    journal.updateTurnSettings(activeTarget!, {
      providerId: value.providerId,
      model: "active-model",
      reasoningEffort: "high",
      authorizationMode: "risk-based-approval",
    }),
  ).toMatchObject({ revision: 3 });
  const stepTarget = journal.activeTurnSettingsTarget(value.turnId!);
  expect(stepTarget).not.toBeNull();
  const step = journal.captureStep(stepTarget!, {
    reasoningEffort: "high",
    authorizationMode: "risk-based-approval",
    instructions: "active instructions",
    providerBinding: { ...providerBinding, model: "active-model" },
  });
  journal.finishStep(value.turnId!, step);
  value.messages.push({ id: "divergent-assistant", role: "assistant", parts: [{ type: "text", text: "done" }] });
  value.updatedAt = "2026-01-01T00:00:02.000Z";
  journal.save(value);

  expect(journal.metadata(value.id)).toMatchObject({
    authorizationMode: "full-access",
    reasoningEffort: "medium",
  });
  expect(journal.turnSettings(value.turnId!)).toMatchObject({
    authorizationMode: "risk-based-approval",
    reasoningEffort: "high",
  });
  expect(journal.claimStartupRecoveries()).toEqual({
    recover: [{ threadId: value.id, decision: "resume-next-step" }],
    interrupt: [],
  });
  expect(journal.turnSettings(value.turnId!)).toMatchObject({
    authorizationMode: "risk-based-approval",
    reasoningEffort: "high",
  });
  journal.close();
});

it("freezes the captured step settings when a later patch advances the same attempt pointer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-step-settings-race-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("step-settings-race", "settings");
  value.status = "running";
  journal.save(value, false, undefined, "initial-model");
  const binding = journal.recoveryBinding(value.turnId!);
  const providerBinding = {
    id: value.providerId,
    model: "initial-model",
    baseUrl: "desktop-relay://inference",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImageInput: true,
    providerKind: "desktop_relay",
  };
  journal.persistRecoveryBoundary(value.turnId!, {
    historyMessageId: binding.historyMessageId,
    historyRevision: binding.historyRevision,
    historyDigest: localRuntimeDigest(value.messages),
    instructionDigest: localRuntimeDigest("initial instructions"),
    toolCatalogDigest: localRuntimeDigest([]),
    workspaceDigest: localRuntimeDigest(value.workspace),
    compactorVersion: "runtime-context-projection-v2",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 3,
      execution: {
        operation: binding.operation,
        assistantMessageId: "assistant",
        reasoningEffort: value.reasoningEffort,
        authorizationMode: value.authorizationMode,
        pluginActivations: [],
        skills: [],
        generateTitle: false,
        activeSkillName: null,
        instructions: "initial instructions",
        providerBinding,
      },
    },
  });
  const captured = journal.activeTurnSettingsTarget(value.turnId!);
  expect(captured).not.toBeNull();
  expect(
    journal.updateTurnSettings(captured!, {
      providerId: "next-provider",
      model: "next-model",
      reasoningEffort: "high",
    }),
  ).toMatchObject({ revision: 2 });

  const step = journal.captureStep(captured!, {
    reasoningEffort: value.reasoningEffort,
    authorizationMode: value.authorizationMode,
    instructions: "initial instructions",
    providerBinding,
  });
  journal.finishStep(value.turnId!, step);

  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  try {
    expect(database.prepare("SELECT settings_revision FROM turn_steps WHERE turn_id=?").get(value.turnId)).toEqual({
      settings_revision: 1,
    });
    expect(
      database.prepare("SELECT next_settings_revision FROM turn_attempts WHERE turn_id=?").get(value.turnId),
    ).toEqual({ next_settings_revision: 2 });
  } finally {
    database.close();
    journal.close();
  }
});

it("carries Turn-scoped settings across a waiting continuation without importing future Thread settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-continuation-settings-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const value = thread("continuation-settings", "settings");
  value.status = "running";
  journal.save(value, false, undefined, "active-model");

  value.status = "waiting";
  value.updatedAt = "2026-01-01T00:00:01.000Z";
  journal.save(value, false, undefined, "active-model");
  const waitingTarget = journal.activeTurnSettingsTarget(value.turnId!);
  expect(waitingTarget).not.toBeNull();
  expect(
    journal.updateTurnSettings(waitingTarget!, {
      providerId: "active-provider",
      model: "active-model",
      reasoningEffort: "high",
      authorizationMode: "risk-based-approval",
    }),
  ).toMatchObject({ revision: 2 });

  value.providerId = "future-provider";
  value.reasoningEffort = "low";
  value.authorizationMode = "full-access";
  value.updatedAt = "2026-01-01T00:00:02.000Z";
  journal.save(value, false, undefined, "future-model");
  expect(journal.metadata(value.id)).toMatchObject({
    providerId: "future-provider",
    reasoningEffort: "low",
    authorizationMode: "full-access",
  });

  value.status = "running";
  value.updatedAt = "2026-01-01T00:00:03.000Z";
  journal.save(value, false, undefined, "future-model");
  expect(journal.turnSettings(value.turnId!)).toEqual({
    providerId: "active-provider",
    reasoningEffort: "high",
    authorizationMode: "risk-based-approval",
  });
  expect(journal.updateTurnSettings(waitingTarget!, { authorizationMode: "ask-for-approval" })).toBeNull();
  expect(journal.activeTurnSettingsTarget(value.turnId!)).toMatchObject({
    attemptEpoch: 2,
    settings: {
      providerId: "active-provider",
      model: "active-model",
      reasoningEffort: "high",
      authorizationMode: "risk-based-approval",
    },
  });

  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  try {
    expect(
      database
        .prepare(`SELECT attempt_epoch,settings_revision,next_settings_revision
          FROM turn_attempts WHERE turn_id=? ORDER BY attempt_epoch`)
        .all(value.turnId),
    ).toEqual([
      { attempt_epoch: 1, settings_revision: 1, next_settings_revision: 2 },
      { attempt_epoch: 2, settings_revision: 2, next_settings_revision: 2 },
    ]);
  } finally {
    database.close();
    journal.close();
  }
});

it("rejects a model step whose Turn and settings owners are different Threads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-settings-foreign-"));
  directories.push(directory);
  const journal = new LocalJournal(directory);
  const first = thread("settings-first", "first");
  const second = thread("settings-second", "second");
  second.turnId = "44444444-4444-4444-8444-444444444444";
  journal.save(first);
  journal.save(second);
  journal.close();

  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  database.exec("PRAGMA foreign_keys=ON");
  try {
    expect(() =>
      database
        .prepare(
          `INSERT INTO turn_steps
           (id,thread_id,turn_id,attempt_epoch,settings_revision,step_index,kind,status,created_at,completed_at)
           VALUES(?,?,?,?,?,0,'model','completed',?,?)`,
        )
        .run("foreign-step", first.id, second.turnId, 1, 1, first.updatedAt, first.updatedAt),
    ).toThrow(/FOREIGN KEY/);
  } finally {
    database.close();
  }
});

it("hydrates authoritative Turn timing and preserves feedback attribution in a fork", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-turn-projection-"));
  directories.push(directory);
  const sourceId = "77777777-7777-4777-8777-777777777777";
  const value = thread(sourceId, "timing");
  value.status = "running";
  value.updatedAt = "2026-01-01T00:00:00.000Z";
  const journal = new LocalJournal(directory);
  const model = "m".repeat(200);
  journal.save(value, false, undefined, model);
  captureLocalModelStep(journal, value, model);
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
    model,
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    durationMs: 4321,
  });
  expect(journal.getFeedbackTarget(sourceId, "assistant")).toEqual({
    turn_id: value.turnId,
    provider_id: "provider",
    model,
  });

  const forkMessages = structuredClone(hydrated.messages);
  Object.assign(forkMessages.at(-1)!.metadata!, { providerId: "forged-provider", model: "forged-model" });
  const fork = { ...thread("fork", "fork"), turnId: null, messages: forkMessages };
  journal.save(fork);
  expect(journal.getFeedbackTarget(fork.id, "assistant")).toEqual({
    turn_id: value.turnId,
    provider_id: "provider",
    model,
  });
  value.messages = hydrated.messages;
  journal.save(value);
  const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
  const stored = database
    .prepare("SELECT content FROM thread_items WHERE thread_id=? AND id=?")
    .get(sourceId, "assistant");
  expect(JSON.parse(String(stored?.content)).metadata).not.toHaveProperty("startedAt");
  expect(JSON.parse(String(stored?.content)).metadata).not.toHaveProperty("completedAt");
  expect(JSON.parse(String(stored?.content)).metadata).not.toHaveProperty("durationMs");
  database.close();
  journal.remove(sourceId);
  expect(journal.get(fork.id).messages.at(-1)?.metadata).toEqual(forkMessages.at(-1)?.metadata);
  journal.close();
});

it.each([2, 3, 5, 6, 7, 8, 9, 10, 11])(
  "rejects non-terminal journal schema version %s and requires reset",
  async (version) => {
    const directory = await mkdtemp(join(tmpdir(), "runtime-schema-reset-"));
    directories.push(directory);
    const journal = new LocalJournal(directory);
    journal.save(thread(`old-schema-${version}`, "reset"));
    journal.close();

    const database = new DatabaseSync(join(directory, "runtime-v3.sqlite"));
    database.exec(`PRAGMA user_version=${version}`);
    database.close();

    expect(() => new LocalJournal(directory)).toThrow("请重置本地会话数据库");
  },
);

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

it("persists context usage and treats missing usage as unknown", async () => {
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

  clearContextUsage(directory, id);
  const legacy = new LocalJournal(directory);
  expect(legacy.get(id).contextUsage).toBeNull();
  legacy.close();
});

it("rejects an invalid authorization mode in the owner settings checkpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-policy-metadata-"));
  directories.push(directory);
  const id = "55555555-5555-4555-8555-555555555555";
  const journal = new LocalJournal(directory);
  journal.save(thread(id, "policy"));
  journal.close();

  corruptAuthorizationMode(directory, id, "automatic");
  const incomplete = new LocalJournal(directory);
  expect(() => incomplete.get(id)).toThrow("authorizationMode");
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
