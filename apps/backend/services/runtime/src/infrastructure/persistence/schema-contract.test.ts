import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { getTableColumns } from "drizzle-orm";

import {
  contextCheckpoints,
  threadItemVersions,
  threadItems,
  threadSettings,
  threads,
  threadTurns,
  turnAttempts,
  turnInputs,
  turnPluginSnapshots,
  turnRecoveryBoundaries,
  turnSteps,
  toolEffects,
} from "./schema.js";

const baselineUrl = new URL("../../../migrations/v1.0.0/v1.0.0.0.up.sql", import.meta.url);
const coreUrl = new URL("../../../../../../../schemas/runtime/persistence-core.json", import.meta.url);
const protocolUrls = ["runtime-server", "runtime-worker", "runtime-sandbox"].map(
  (name) => new URL(`../../../../../../../schemas/openapi/${name}.json`, import.meta.url),
);
const runtimeCoreTables = {
  threads,
  thread_settings: threadSettings,
  thread_turns: threadTurns,
  thread_items: threadItems,
  thread_item_versions: threadItemVersions,
  turn_attempts: turnAttempts,
  turn_inputs: turnInputs,
  context_checkpoints: contextCheckpoints,
  turn_plugin_snapshots: turnPluginSnapshots,
  turn_recovery_boundaries: turnRecoveryBoundaries,
  turn_steps: turnSteps,
  tool_effects: toolEffects,
};

test("Runtime baseline is tenant-neutral and media tools use only generic internal tasks", async () => {
  const sql = await readFile(baselineUrl, "utf8");
  const runtimePersistenceCore = JSON.parse(await readFile(coreUrl, "utf8")) as Record<string, string[]>;

  for (const forbidden of [
    "tenant_id",
    "workspace_id",
    "user_id",
    "video_productions",
    "production_events",
    "production_artifacts",
    "production_decisions",
    "production_cost_entries",
  ]) {
    assert.equal(sql.includes(forbidden), false, `${forbidden} must not be persisted by Runtime`);
  }

  assert.match(sql, /CREATE TABLE public\.thread_turns\s*\(/);
  assert.doesNotMatch(sql, /CREATE TABLE public\.turns\s*\(/);
  assert.match(sql, /CREATE UNIQUE INDEX ux_thread_turns_one_active\s+ON public\.thread_turns \(thread_id\)/);
  assert.deepEqual(
    [...sql.matchAll(/CREATE TABLE public\.([a-z_]+)/g)].map((match) => match[1]),
    [
      "threads",
      "thread_settings",
      "thread_turns",
      "thread_items",
      "thread_item_versions",
      "context_checkpoints",
      "thread_files",
      "thread_file_save_operations",
      "turn_plugin_snapshots",
      "turn_attempts",
      "turn_recovery_boundaries",
      "turn_inputs",
      "turn_leases",
      "turn_steps",
      "tool_effects",
      "turn_sandbox_executions",
      "workspace_effects",
      "artifact_occurrences",
      "sandbox_workspace_checkout",
      "asset_claim_intents",
      "thread_artifact_cleanup_outbox",
      "tasks",
    ],
  );
  assert.match(sql, /WHERE status IN \('running', 'cancel_requested', 'waiting'\)/);
  assert.match(sql, /CONSTRAINT ux_thread_turns_thread_id UNIQUE \(thread_id, id\)/);
  const turnBody = sql.match(/CREATE TABLE public\.thread_turns\s*\(([\s\S]*?)\n\);/)?.[1] ?? "";
  assert.doesNotMatch(turnBody, /^\s{4}(provider_id|model)\s/m);
  assert.match(sql, /CONSTRAINT ux_thread_items_thread_id UNIQUE \(thread_id, id\)/);
  assert.match(
    sql,
    /CONSTRAINT fk_threads_current_settings\s+FOREIGN KEY \(id, current_settings_revision\)\s+REFERENCES public\.thread_settings\(thread_id, revision\)/,
  );
  assert.match(sql, /CREATE TRIGGER trg_thread_items_append_version\s+BEFORE INSERT OR UPDATE/);
  assert.match(
    sql,
    /IF TG_OP = 'INSERT'[\s\S]*?ON CONFLICT \(thread_id, item_id, revision\) DO NOTHING;[\s\S]*?RETURN NEW;/,
  );
  assert.doesNotMatch(sql, /fk_thread_item_versions_item/);
  assert.match(
    sql,
    /CONSTRAINT fk_turn_attempts_next_settings\s+FOREIGN KEY \(thread_id, next_settings_revision\)\s+REFERENCES public\.thread_settings\(thread_id, revision\)/,
  );
  assert.match(
    sql,
    /CONSTRAINT fk_turn_steps_turn\s+FOREIGN KEY \(thread_id, turn_id\)\s+REFERENCES public\.thread_turns\(thread_id, id\)/,
  );
  assert.match(
    sql,
    /CONSTRAINT fk_turn_steps_settings\s+FOREIGN KEY \(thread_id, settings_revision\)\s+REFERENCES public\.thread_settings\(thread_id, revision\)/,
  );
  assert.match(sql, /CREATE TABLE public\.tasks/);
  assert.match(sql, /CONSTRAINT ux_tasks_owner UNIQUE \(owner_service, owner_ref\)/);
  assert.doesNotMatch(sql, /extension_state|task_items/);

  for (const [table, columns] of Object.entries(runtimePersistenceCore)) {
    const body = sql.match(new RegExp(`CREATE TABLE public\\.${table}\\s*\\(([\\s\\S]*?)\\n\\);`))?.[1];
    assert.ok(body, `missing shared Runtime table ${table}`);
    for (const column of columns) {
      assert.match(body, new RegExp(`^\\s{4}${column}\\s`, "m"), `${table}.${column} must remain host-neutral`);
    }
    const drizzleColumns = Object.values(
      getTableColumns(runtimeCoreTables[table as keyof typeof runtimeCoreTables]),
    ).map((column) => column.name);
    assert.ok(
      columns.every((column) => drizzleColumns.includes(column)),
      `${table} Drizzle schema drifted from the core`,
    );
  }
  assert.ok(runtimePersistenceCore.threads?.includes("current_settings_revision"));
  assert.ok(runtimePersistenceCore.turn_attempts?.includes("settings_revision"));
  assert.ok(runtimePersistenceCore.turn_attempts?.includes("next_settings_revision"));
  assert.ok(runtimePersistenceCore.turn_steps?.includes("settings_revision"));
});

test("Runtime wire protocols contain no product identity scope", async () => {
  for (const url of protocolUrls) {
    const protocol = await readFile(url, "utf8");
    for (const forbidden of ["tenant_id", "workspace_id", "user_id", "tenantId", "workspaceId", "userId"]) {
      assert.equal(protocol.includes(forbidden), false, `${forbidden} must not appear in ${url.pathname}`);
    }
  }
});
