import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

import { getTableColumns } from "drizzle-orm";

import {
  sessionCallResults,
  sessionCalls,
  sessionChildDeliveries,
  sessionChildSessions,
  sessionCommits,
  sessionContentParts,
  sessionContextChanges,
  sessionContextCheckpoints,
  sessionDeliveries,
  sessionEffects,
  sessionHostOperations,
  sessionExecutionAttempts,
  sessionInteractions,
  sessionModelRuns,
  sessionPermissionGrants,
  sessionApprovalGrants,
  sessionResponses,
  sessionSettings,
  sessionTasks,
  sessionTurnAttempts,
  sessionTurnPluginSnapshots,
  sessionTurnRecoveryBoundaries,
  sessionTurns,
  sessions,
} from "./schema.js";

interface ForeignKeyContract {
  columns: string[];
  table: string;
  target: string[];
  onDelete?: string;
  deferrable?: boolean;
}

interface IndexContract {
  columns: string[];
  unique?: boolean;
  where?: string;
}

interface TableContract {
  columns: Record<string, string>;
  primaryKey: string[];
  foreignKeys?: ForeignKeyContract[];
  uniques?: string[][];
  indexes?: IndexContract[];
}

interface PersistenceContract {
  semanticTables: string[];
  recoveryTables: string[];
  forbiddenCoreTables: string[];
  tables: Record<string, TableContract>;
}

const migrationsUrl = new URL("../../../migrations/v1.0.0/", import.meta.url);
const coreUrl = new URL("../../../../../../../schemas/runtime/persistence-core.json", import.meta.url);
const protocolUrls = ["runtime-server", "runtime-worker", "runtime-sandbox"].map(
  (name) => new URL("../../../../../../../schemas/openapi/" + name + ".json", import.meta.url),
);

const runtimeCoreTables = {
  sessions,
  session_commits: sessionCommits,
  session_settings: sessionSettings,
  session_deliveries: sessionDeliveries,
  session_turns: sessionTurns,
  session_model_runs: sessionModelRuns,
  session_content_parts: sessionContentParts,
  session_calls: sessionCalls,
  session_call_results: sessionCallResults,
  session_execution_attempts: sessionExecutionAttempts,
  session_effects: sessionEffects,
  session_interactions: sessionInteractions,
  session_responses: sessionResponses,
  session_permission_grants: sessionPermissionGrants,
  session_approval_grants: sessionApprovalGrants,
  session_tasks: sessionTasks,
  session_child_sessions: sessionChildSessions,
  session_child_deliveries: sessionChildDeliveries,
  session_context_changes: sessionContextChanges,
  session_host_operations: sessionHostOperations,
  session_turn_attempts: sessionTurnAttempts,
  session_turn_recovery_boundaries: sessionTurnRecoveryBoundaries,
  session_context_checkpoints: sessionContextCheckpoints,
  session_turn_plugin_snapshots: sessionTurnPluginSnapshots,
};

const sqlTypeByLogicalType: Record<string, string> = {
  id: "text",
  string: "text",
  integer: "bigint",
  number: "double precision",
  boolean: "boolean",
  json: "jsonb",
  timestamp: "timestamptz",
};

const drizzleTypeByLogicalType: Record<string, RegExp> = {
  id: /^text$/,
  string: /^text$/,
  integer: /^bigint$/,
  number: /^double precision$/,
  boolean: /^boolean$/,
  json: /^jsonb$/,
  timestamp: /^timestamp.*with time zone$/,
};

function tableBody(sql: string, table: string): string {
  return sql.match(new RegExp("CREATE TABLE public\\." + table + " \\(([\\s\\S]*?)\\n\\);"))?.[1] ?? "";
}

async function migrationHeadSql(): Promise<string> {
  const files = (await readdir(migrationsUrl))
    .filter((name) => /^v1\.0\.0\.\d+\.up\.sql$/u.test(name))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  return (await Promise.all(files.map((name) => readFile(new URL(name, migrationsUrl), "utf8")))).join("\n");
}

function currentColumnDefinitions(sql: string, table: string): Map<string, string> {
  const definitions = new Map<string, string>();
  const body = tableBody(sql, table);
  for (const match of body.matchAll(
    /^    ([a-z_]+) ((?:text|bigint|double precision|boolean|jsonb|timestamptz)[^,]*)/gmu,
  )) {
    definitions.set(match[1]!, match[2]!.trim());
  }
  const alterations = sql.matchAll(new RegExp("ALTER TABLE public\\." + escapePattern(table) + "([\\s\\S]*?);", "gu"));
  for (const alteration of alterations) {
    const body = alteration[1]!;
    for (const match of body.matchAll(/\bDROP COLUMN\s+([a-z_]+)/gu)) definitions.delete(match[1]!);
    for (const match of body.matchAll(
      /\bADD COLUMN\s+([a-z_]+)\s+((?:text|bigint|double precision|boolean|jsonb|timestamptz)[^,\n;]*)/gu,
    )) {
      definitions.set(match[1]!, match[2]!.trim());
    }
  }
  return definitions;
}

function escapePattern(value: string): string {
  return value.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
}

test("Runtime migration head implements the session persistence contract", async () => {
  const sql = await migrationHeadSql();
  const contract = JSON.parse(await readFile(coreUrl, "utf8")) as PersistenceContract;
  const tableOrder = [...contract.semanticTables, ...contract.recoveryTables];
  const createdTables = [...sql.matchAll(/CREATE TABLE public\.([a-z_]+)/g)].map((match) => match[1]);

  assert.deepEqual(createdTables.slice(0, tableOrder.length), tableOrder);
  assert.deepEqual(Object.keys(runtimeCoreTables), tableOrder);

  for (const forbidden of contract.forbiddenCoreTables) {
    assert.doesNotMatch(sql, new RegExp("CREATE TABLE public\\." + escapePattern(forbidden) + "\\s*\\("));
    assert.equal(forbidden in runtimeCoreTables, false);
  }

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
    assert.equal(sql.includes(forbidden), false, forbidden + " must not be persisted by Runtime");
  }

  for (const [table, tableContract] of Object.entries(contract.tables)) {
    assert.ok(table in runtimeCoreTables, "shared Runtime table " + table + " has no Drizzle mapping");

    const body = tableBody(sql, table);
    assert.ok(body, "missing shared Runtime table " + table);
    const sqlColumns = currentColumnDefinitions(sql, table);
    assert.deepEqual(
      [...sqlColumns.keys()].sort(),
      Object.keys(tableContract.columns).sort(),
      table + " SQL columns drifted",
    );

    const drizzleTable = runtimeCoreTables[table as keyof typeof runtimeCoreTables];
    const drizzleColumns = getTableColumns(drizzleTable);
    assert.deepEqual(
      Object.values(drizzleColumns)
        .map((column) => column.name)
        .sort(),
      Object.keys(tableContract.columns).sort(),
      table + " Drizzle columns drifted",
    );

    for (const [columnName, columnContract] of Object.entries(tableContract.columns)) {
      const nullable = columnContract.endsWith("?");
      const logicalType = columnContract.slice(0, -1);
      const sqlType = sqlTypeByLogicalType[logicalType];
      const line = sqlColumns.get(columnName) ?? "";

      assert.match(
        line,
        new RegExp("^" + escapePattern(sqlType) + "(?: |$)"),
        table + "." + columnName + " SQL type drifted",
      );
      assert.equal(line.includes("NOT NULL"), !nullable, table + "." + columnName + " SQL nullability drifted");

      const drizzleColumn = Object.values(drizzleColumns).find((column) => column.name === columnName);
      assert.ok(drizzleColumn, table + "." + columnName + " missing from Drizzle");
      assert.match(
        drizzleColumn.getSQLType(),
        drizzleTypeByLogicalType[logicalType],
        table + "." + columnName + " Drizzle type drifted",
      );
      assert.equal(drizzleColumn.notNull, !nullable, table + "." + columnName + " Drizzle nullability drifted");
    }

    assert.match(
      body,
      new RegExp("PRIMARY KEY \\(" + tableContract.primaryKey.map(escapePattern).join(", ") + "\\)"),
      table + " primary key drifted",
    );

    for (const columns of tableContract.uniques ?? []) {
      assert.match(
        body,
        new RegExp("UNIQUE \\(" + columns.map(escapePattern).join(", ") + "\\)"),
        table + " unique constraint drifted",
      );
    }

    for (const foreignKey of tableContract.foreignKeys ?? []) {
      const pattern =
        "FOREIGN KEY \\(" +
        foreignKey.columns.map(escapePattern).join(", ") +
        "\\)\\s+REFERENCES public\\." +
        escapePattern(foreignKey.table) +
        " \\(" +
        foreignKey.target.map(escapePattern).join(", ") +
        "\\)" +
        (foreignKey.onDelete ? " ON DELETE " + foreignKey.onDelete.toUpperCase() : "") +
        (foreignKey.deferrable ? "\\s+DEFERRABLE INITIALLY DEFERRED" : "");
      assert.match(sql, new RegExp(pattern), table + " foreign key drifted");
    }

    for (const indexContract of tableContract.indexes ?? []) {
      const indexPrefix =
        "CREATE " +
        (indexContract.unique ? "UNIQUE " : "") +
        "INDEX [a-z_]+ ON public\\." +
        table +
        " \\(" +
        indexContract.columns.map(escapePattern).join(", ") +
        "\\)";
      const indexMatch = sql.match(new RegExp(indexPrefix + "(?: WHERE ([^;\\n]+))?"));
      assert.ok(indexMatch, table + " index drifted");
      if (indexContract.where) {
        assert.equal(indexMatch[1]?.replace(/\s+/g, "").trim(), indexContract.where.replace(/\s+/g, ""));
      }
    }
  }

  assert.match(
    sql,
    /FOREIGN KEY \(id, current_settings_revision\)\s+REFERENCES public\.session_settings \(session_id, revision\)\s+DEFERRABLE INITIALLY DEFERRED/,
  );
  assert.match(
    sql,
    /FOREIGN KEY \(id, selected_turn_id\)\s+REFERENCES public\.session_turns \(session_id, id\)\s+DEFERRABLE INITIALLY DEFERRED/,
  );
  assert.match(
    sql,
    /FOREIGN KEY \(session_id, terminal_attempt_id\)\s+REFERENCES public\.session_execution_attempts \(session_id, id\)\s+DEFERRABLE INITIALLY DEFERRED/,
  );

  for (const table of contract.semanticTables) {
    const columns = contract.tables[table]?.columns ?? {};
    for (const prefix of ["introduced", "consumed", "closed", "settled"]) {
      const position = prefix + "_position";
      const index = prefix + "_index";
      assert.equal(position in columns, index in columns, table + " must persist complete fact coordinates");
      if (position in columns) {
        const pattern =
          "ALTER TABLE public\\." +
          table +
          "[\\s\\S]*?FOREIGN KEY \\(session_id, " +
          position +
          "\\)[\\s\\S]*?REFERENCES public\\.session_commits \\(session_id, position\\)";
        assert.match(sql, new RegExp(pattern), table + "." + position + " must reference the commit stream");
      }
    }
  }

  assert.match(
    sql,
    /CREATE UNIQUE INDEX ux_session_turns_one_active ON public\.session_turns \(session_id\) WHERE status = 'running'/,
  );
  assert.match(
    sql,
    /CREATE UNIQUE INDEX ux_session_execution_attempts_one_active ON public\.session_execution_attempts \(session_id, call_id\) WHERE status IN \('prepared', 'running'\)/,
  );
  assert.match(
    sql,
    /CREATE UNIQUE INDEX ux_session_interactions_one_open_subject ON public\.session_interactions \(session_id, subject_type, subject_id\) WHERE status = 'open'/,
  );
  assert.match(sql, /execution_owner IN \('runtime', 'client', 'provider'\)/);
  assert.doesNotMatch(sql, /execution_owner IN \([^)]*'desktop'/);
  assert.doesNotMatch(sql, /append_thread_item_version|trg_thread_items_append_version/);
});

test("Runtime wire protocols contain no product identity scope", async () => {
  for (const url of protocolUrls) {
    const protocol = await readFile(url, "utf8");
    for (const forbidden of ["tenant_id", "workspace_id", "user_id", "tenantId", "workspaceId", "userId"]) {
      assert.equal(protocol.includes(forbidden), false, forbidden + " must not appear in " + url.pathname);
    }
  }
});

test("Runtime OpenAPI owns the durable Interaction response contract", async () => {
  const document = JSON.parse(await readFile(protocolUrls[0]!, "utf8")) as {
    paths: Record<string, { post?: { responses?: Record<string, unknown> } }>;
    components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> };
  };
  const operation = document.paths["/v1/sessions/{session_id}/interactions/{interaction_id}/responses"]?.post;
  assert.ok(operation);
  assert.deepEqual(Object.keys(operation.responses ?? {}), ["202", "400", "401", "404", "409", "500"]);
  for (const schema of [
    "InteractionPresentationBinding",
    "InteractionApprovalOptions",
    "InteractionResponseInput",
    "InteractionResponseValue",
    "InteractionResponseResult",
  ]) {
    assert.ok(document.components.schemas[schema], `missing Runtime Interaction schema ${schema}`);
  }
  assert.ok(document.components.schemas.SessionDetail?.required?.includes("interaction_bindings"));
  assert.ok(document.components.schemas.SessionDetail?.properties?.interaction_bindings);
});
