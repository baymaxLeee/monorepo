import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  admitAndReceive,
  canonicalDigest,
  failTurn,
  completeTurn,
  fact,
  SessionCommands,
  StoredRuntimeSession,
  RUNTIME_SESSION_COMMIT_RESCAN_MS,
  RuntimeTurnAttemptOwnershipConflictError,
  toRuntimeSessionCommit,
  transition,
} from "@repo/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";

import { LocalJournal } from "../electron/runtime/journal";

interface PersistenceTable {
  readonly columns: Readonly<Record<string, string>>;
  readonly primaryKey: readonly string[];
  readonly foreignKeys?: readonly {
    readonly columns: readonly string[];
    readonly table: string;
    readonly target: readonly string[];
    readonly onDelete?: string;
  }[];
}

interface PersistenceContract {
  readonly version: number;
  readonly semanticTables: readonly string[];
  readonly recoveryTables: readonly string[];
  readonly tables: Readonly<Record<string, PersistenceTable>>;
  readonly forbiddenCoreTables: readonly string[];
}

const contract = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../../../schemas/runtime/persistence-core.json"), "utf8"),
) as PersistenceContract;
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function directory(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  directories.push(value);
  return value;
}

function openDatabase(path: string): DatabaseSync {
  return new DatabaseSync(join(path, "runtime-v3.sqlite"));
}

function createSession(journal: LocalJournal, sessionId: string): void {
  journal.createSession({
    sessionId,
    createdAt: "2026-12-02T00:00:00.000Z",
    settings: {
      providerId: "provider",
      model: "model",
      reasoningEffort: "medium",
      authorizationMode: "ask-for-approval",
    },
  });
}

it("replays committed input then wakes an idle reader for a separate Session writer", async () => {
  const journal = new LocalJournal(await directory("runtime-input-watch-"));
  const controller = new AbortController();
  try {
    createSession(journal, "parent");
    const writer = new StoredRuntimeSession("parent", journal);
    await writer.transition({ at: new Date().toISOString(), commitId: "start" }, () =>
      transition([{ type: "session.started", data: {} }]),
    );
    const reader = journal.subscribe("parent", 0, controller.signal);
    expect((await reader.next()).value?.facts[0]?.type).toBe("session.started");
    const next = reader.next();
    await writer.transition({ at: new Date().toISOString(), commitId: "mail" }, () =>
      transition([{ type: "delivery.admitted", data: { deliveryId: "mail" } }]),
    );
    expect((await next).value?.facts[0]?.type).toBe("delivery.admitted");
    const idle = reader.next();
    controller.abort();
    expect((await idle).done).toBe(true);
  } finally {
    controller.abort();
    journal.close();
  }
});

it("deletes a Runtime Session tree through the journal owner", async () => {
  const path = await directory("runtime-delete-tree-");
  const journal = new LocalJournal(path);
  try {
    createSession(journal, "parent");
    createSession(journal, "child");
    const database = openDatabase(path);
    try {
      database
        .prepare(`INSERT INTO session_turns
          (id,session_id,introduced_position,introduced_index,cause_json,status,model_run_count,started_at)
          VALUES(?,?,?,?,?,?,?,?)`)
        .run("turn", "parent", 0, 0, "{}", "running", 1, "2026-12-02T00:00:00.000Z");
      database
        .prepare(`INSERT INTO session_model_runs
          (id,session_id,owner_type,owner_id,settings_revision,introduced_position,introduced_index,status,started_at)
          VALUES(?,?,?,?,?,?,?,?,?)`)
        .run("model", "parent", "turn", "turn", 1, 0, 0, "running", "2026-12-02T00:00:00.000Z");
      database
        .prepare(`INSERT INTO session_context_changes
          (id,session_id,turn_id,introduced_position,introduced_index,kind,status,selects_none,started_at)
          VALUES(?,?,?,?,?,?,?,?,?)`)
        .run("context", "parent", "turn", 0, 0, "compaction", "running", 1, "2026-12-02T00:00:00.000Z");
      database
        .prepare(`INSERT INTO session_host_operations
          (session_id,operation_id,input_digest,host_execution_id,host_incarnation,host_capability_digest,state,dispatched_at)
          VALUES(?,?,?,?,?,?,?,?)`)
        .run(
          "parent",
          "operation",
          "input",
          "execution",
          "incarnation",
          "capabilities",
          "running",
          "2026-12-02T00:00:00.000Z",
        );
      database
        .prepare(`INSERT INTO session_deliveries
          (id,session_id,introduced_position,introduced_index,status,turn_id,started_at)
          VALUES(?,?,?,?,?,?,?)`)
        .run("delivery", "parent", 0, 0, "admitted", "turn", "2026-12-02T00:00:00.000Z");
      database
        .prepare(`INSERT INTO session_interactions
          (id,session_id,turn_id,introduced_position,introduced_index,subject_type,subject_id,subject_revision,request_json,status,started_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run("interaction", "parent", "turn", 0, 0, "turn", "turn", 0, "{}", "open", "2026-12-02T00:00:00.000Z");
      database
        .prepare(`INSERT INTO session_responses
          (id,session_id,turn_id,interaction_id,delivery_id,introduced_position,introduced_index,subject_revision,idempotency_key,value_digest,status,started_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          "response",
          "parent",
          "turn",
          "interaction",
          "delivery",
          0,
          0,
          0,
          "response-key",
          "response-value",
          "submitted",
          "2026-12-02T00:00:00.000Z",
        );
      database
        .prepare(`INSERT INTO session_approval_grants
          (id,session_id,source_interaction_id,source_response_id,introduced_position,introduced_index,cache_key_json,cache_key_digest,policy_revision,status,started_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          "approval",
          "parent",
          "interaction",
          "response",
          0,
          0,
          "{}",
          "approval-key",
          "policy",
          "active",
          "2026-12-02T00:00:00.000Z",
        );
      database
        .prepare(`INSERT INTO session_child_sessions
          (id,session_id,turn_id,owner_type,owner_id,introduced_position,introduced_index,name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`)
        .run("child", "parent", "turn", "task", "task", 0, 0, "helper", "2026-12-02T00:00:00.000Z");
    } finally {
      database.close();
    }

    expect(journal.deleteSessionTree("parent")).toEqual(["parent", "child"]);

    const after = openDatabase(path);
    try {
      expect(after.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([]);
      expect(after.prepare("SELECT id FROM session_child_sessions").all()).toEqual([]);
      expect(after.prepare("SELECT id FROM session_model_runs").all()).toEqual([]);
      expect(after.prepare("SELECT id FROM session_context_changes").all()).toEqual([]);
      expect(after.prepare("SELECT operation_id FROM session_host_operations").all()).toEqual([]);
      expect(after.prepare("SELECT id FROM session_approval_grants").all()).toEqual([]);
      expect(after.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      after.close();
    }
  } finally {
    journal.close();
  }
});

it("[journal conformance] rescans the final commit written through another LocalJournal", async () => {
  vi.useFakeTimers();
  const path = await directory("runtime-cross-instance-rescan-");
  const readerJournal = new LocalJournal(path);
  const writerJournal = new LocalJournal(path);
  const sessionId = "session-cross-instance-rescan";
  const controller = new AbortController();
  try {
    createSession(readerJournal, sessionId);
    const reader = readerJournal.subscribe(sessionId, 0, controller.signal);
    const finalLine = reader.next();
    await Promise.resolve();

    await new StoredRuntimeSession(sessionId, writerJournal).transition(
      { at: "2026-12-02T00:00:01.000Z", commitId: "final-cross-instance-commit" },
      () => transition([{ type: "session.started", data: {} }]),
    );

    await vi.advanceTimersByTimeAsync(RUNTIME_SESSION_COMMIT_RESCAN_MS);
    expect((await finalLine).value?.facts[0]?.type).toBe("session.started");

    const idle = reader.next();
    controller.abort();
    expect((await idle).done).toBe(true);
    await reader.return();
  } finally {
    controller.abort();
    writerJournal.close();
    readerJournal.close();
    vi.useRealTimers();
  }
});

it("[journal conformance] burst replay hands off to live subscription without loss or duplicate", async () => {
  const journal = new LocalJournal(await directory("runtime-burst-subscription-"));
  const sessionId = "session-burst-subscription";
  const controller = new AbortController();
  try {
    createSession(journal, sessionId);
    const session = new StoredRuntimeSession(sessionId, journal);
    await session.transition({ at: "2026-12-02T00:00:01.000Z", commitId: "burst-start" }, () =>
      transition([{ type: "session.started", data: {} }]),
    );
    const burstSize = 80;
    for (let index = 0; index < burstSize; index++) {
      await session.transition({ at: "2026-12-02T00:00:02.000Z", commitId: `burst-${index}` }, () =>
        transition([{ type: "delivery.admitted", data: { deliveryId: `burst-${index}` } }]),
      );
    }

    const reader = journal.subscribe(sessionId, 0, controller.signal);
    const replayed: string[] = [];
    for (let index = 0; index < burstSize + 1; index++) {
      const line = (await reader.next()).value;
      if (line?.facts[0]?.type === "delivery.admitted") replayed.push(line.facts[0].data.deliveryId);
    }
    expect(replayed).toEqual(Array.from({ length: burstSize }, (_, index) => `burst-${index}`));

    const live = reader.next();
    await session.transition({ at: "2026-12-02T00:00:03.000Z", commitId: "burst-live" }, () =>
      transition([{ type: "delivery.admitted", data: { deliveryId: "burst-live" } }]),
    );
    expect((await live).value?.facts[0]).toMatchObject({
      type: "delivery.admitted",
      data: { deliveryId: "burst-live" },
    });
    const idle = reader.next();
    controller.abort();
    expect((await idle).done).toBe(true);
    await reader.return();
  } finally {
    controller.abort();
    journal.close();
  }
});

it("[journal conformance] concurrent writers preserve one owner and every admitted delivery", async () => {
  const path = await directory("runtime-concurrent-writers-");
  const sessionId = "session-concurrent-writers";
  const turnId = "turn-concurrent-writers";
  const journal = new LocalJournal(path);
  const writers: LocalJournal[] = [];
  try {
    createSession(journal, sessionId);
    const session = new StoredRuntimeSession(sessionId, journal);
    await session.startTurnAttempt(
      { at: "2026-12-02T00:00:01.000Z", commitId: "concurrent-turn-started" },
      {
        attemptEpoch: 0,
        historyRevision: 0,
        nextSettingsRevision: 1,
        operation: "delivery",
        ownerToken: "owner-concurrent-writers",
        settingsRevision: 1,
        startedAt: "2026-12-02T00:00:01.000Z",
        status: "running",
        turnId,
        workspaceGeneration: "workspace-1",
      },
      (view) =>
        admitAndReceive(view, {
          delivery: {
            deliveryId: "initial",
            parts: [{ kind: "text", text: "start" }],
            principal: { id: "user", type: "user" },
            source: { channel: "desktop" },
          },
          turnId,
        }),
    );

    const writerCount = 16;
    for (let index = 0; index < writerCount; index++) writers.push(new LocalJournal(path));
    await Promise.all(
      writers.map((writer, index) =>
        new StoredRuntimeSession(sessionId, writer)
          .forTurnAttempt(turnId, 0)
          .transition({ at: "2026-12-02T00:00:02.000Z", commitId: `concurrent-writer-${index}` }, (view) =>
            SessionCommands.admitTurnInput(view, {
              turnId,
              deliveryId: `concurrent-delivery-${index}`,
              mode: "follow-up",
              parts: [{ kind: "text", text: `input-${index}` }],
              principal: { id: "user", type: "user" },
            }),
          ),
      ),
    );

    const projection = await session.load();
    expect(projection.position).toBe(writerCount + 1);
    expect(Object.keys(projection.view.deliveries).filter((id) => id.startsWith("concurrent-delivery-"))).toHaveLength(
      writerCount,
    );
    const database = openDatabase(path);
    try {
      expect(
        database.prepare("SELECT count(*) AS count FROM session_commits WHERE session_id=?").get(sessionId)?.count,
      ).toBe(writerCount + 1);
      expect(
        database.prepare("SELECT attempt_epoch,status FROM session_turn_attempts WHERE session_id=?").all(sessionId),
      ).toEqual([{ attempt_epoch: 0, status: "running" }]);
    } finally {
      database.close();
    }
  } finally {
    for (const writer of writers) writer.close();
    journal.close();
  }
});

it("installs exactly the shared Runtime persistence contract", async () => {
  const path = await directory("runtime-contract-");
  const journal = new LocalJournal(path);
  journal.close();
  const database = openDatabase(path);
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    expect(tables).toEqual(Object.keys(contract.tables).sort());
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(contract.version);
    expect(database.prepare("PRAGMA application_id").get()?.application_id).toBe(0x52545632);

    for (const [name, table] of Object.entries(contract.tables)) {
      const columns = database.prepare(`PRAGMA table_info(${name})`).all();
      expect(
        columns.map((row) => String(row.name)),
        name,
      ).toEqual(Object.keys(table.columns));
      expect(
        columns
          .filter((row) => Number(row.pk) > 0)
          .sort((left, right) => Number(left.pk) - Number(right.pk))
          .map((row) => String(row.name)),
        `${name} primary key`,
      ).toEqual(table.primaryKey);
      for (const column of columns) {
        const logical = table.columns[String(column.name)];
        expect(String(column.type).toLowerCase(), `${name}.${String(column.name)} type`).toBe(
          logical.startsWith("integer") || logical.startsWith("boolean")
            ? "integer"
            : logical.startsWith("number")
              ? "real"
              : "text",
        );
        expect(Number(column.notnull), `${name}.${String(column.name)} nullability`).toBe(
          logical.endsWith("!") ? 1 : 0,
        );
      }

      const foreignKeyRows = database.prepare(`PRAGMA foreign_key_list(${name})`).all();
      const groups = new Map<number, (typeof foreignKeyRows)[number][]>();
      for (const foreignKeyRow of foreignKeyRows) {
        const id = Number(foreignKeyRow.id);
        const group = groups.get(id) ?? [];
        group.push(foreignKeyRow);
        groups.set(id, group);
      }
      const actualForeignKeys = [...groups.values()]
        .map((rows) => {
          const ordered = rows.toSorted((left, right) => Number(left.seq) - Number(right.seq));
          return {
            table: String(ordered[0].table),
            columns: ordered.map((row) => String(row.from)),
            target: ordered.map((row) => String(row.to)),
            onDelete: String(ordered[0].on_delete).toLowerCase(),
          };
        })
        .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
      const expectedForeignKeys = (table.foreignKeys ?? [])
        .map((foreignKey) => ({
          table: foreignKey.table,
          columns: [...foreignKey.columns],
          target: [...foreignKey.target],
          onDelete: foreignKey.onDelete ?? "no action",
        }))
        .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
      expect(actualForeignKeys, `${name} foreign keys`).toEqual(expectedForeignKeys);
    }

    for (const forbidden of contract.forbiddenCoreTables) expect(tables).not.toContain(forbidden);
    const ddl = database
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => String(row.sql))
      .join("\n");
    expect(ddl).not.toMatch(/\bthreads?\b|thread_|sessionId|\bitems?\b|item_/);
  } finally {
    database.close();
  }
});

it("commits one canonical Session line and every projection atomically", async () => {
  const path = await directory("runtime-append-");
  const sessionId = "session-1";
  const journal = new LocalJournal(path);
  createSession(journal, sessionId);

  const opening = toRuntimeSessionCommit(
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "delivery-1", principal: { id: "user", type: "user" } }),
      fact("turn.started", { turnId: "turn-1", cause: { deliveryId: "delivery-1" }, follows: null }),
      fact("delivery.consumed", { deliveryId: "delivery-1", turnId: "turn-1", parts: [{ kind: "text", text: "run" }] }),
      fact("model.requested", { modelRunId: "run-1", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
      fact("model.started", { modelRunId: "run-1", modelId: "model", attempt: 0 }),
      fact("content.completed", {
        partId: "part-1",
        modelRunId: "run-1",
        ordinal: 0,
        kind: "text",
        phase: "reply",
        providerOptions: { model: { trace: "content" } },
        value: "working",
      }),
      fact("call.requested", {
        callId: "call-1",
        owner: { modelRunId: "run-1" },
        capability: { kind: "tool", name: "write_file" },
        input: { path: "a.txt" },
        inputSchemaInput: { path: "a.txt", raw: true },
        inputDigest: canonicalDigest({ path: "a.txt" }),
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        ordinal: 1,
        providerOptions: { model: { trace: "call" } },
      }),
      fact("call.started", { callId: "call-1", clearedBy: { policy: "workspace" }, taskId: "task-1" }),
      fact("attempt.prepared", {
        actionDigest: "action-1",
        attemptId: "attempt-1",
        callId: "call-1",
        ordinal: 1,
        turnAttemptEpoch: 0,
        authorityDigest: "authority-1",
        policyRevision: "policy-1",
        sandboxProfile: "workspace",
        workspaceGeneration: "workspace-1",
        plan: {
          version: "codex-execution-plan-v3",
          executionContractRevision: "codex-execution-contract-v1",
          sessionId: "session-1",
          turnId: "turn-1",
          modelRunId: "model-1",
          authorizationMode: "ask-for-approval",
          environment: { location: "local" },
          callId: "call-1",
          tool: { name: "write_file", catalogRevision: "catalog-1" },
          inputDigest: canonicalDigest({ path: "a.txt" }),
          action: { path: "a.txt" },
          actionDigest: "action-1",
          requestedAuthority: { paths: ["a.txt"] },
          authorityDigest: "authority-1",
          policyRevision: "policy-1",
          sandboxProfile: "workspace",
          workspaceGeneration: "workspace-1",
          hostCapabilityDigest: "capability-1",
          effectClass: "write",
          operationId: "operation-1",
        },
      }),
      fact("attempt.started", { attemptId: "attempt-1" }),
      fact("effect.claimed", {
        effectId: "effect-1",
        callId: "call-1",
        attemptId: "attempt-1",
        operationId: "operation-1",
        effectClass: "write",
        inputDigest: "effect-input-1",
      }),
      fact("interaction.opened", {
        interactionId: "interaction-1",
        subject: { callId: "call-1" },
        subjectRevision: 0,
        request: { kind: "question", prompt: "Continue?" },
      }),
      fact("permission.granted", {
        grantId: "grant-1",
        sourceCallId: "call-1",
        scope: "turn",
        authority: { paths: ["a.txt"] },
        authorityDigest: "authority-1",
        policyRevision: "policy-1",
      }),
      fact("task.started", { taskId: "task-1", startedBy: { callId: "call-1" }, kind: "agent", name: "helper" }),
      fact("child.opened", { sessionId: "child-1", owner: { taskId: "task-1" }, name: "helper" }),
      fact("child.sent", { sessionId: "child-1", childDeliveryId: "child-delivery-1", callId: "call-1" }),
      fact("context.started", { changeId: "change-1", kind: "compaction", turnId: "turn-1" }),
    ]),
    { at: "2026-12-02T00:00:01.000Z", commitId: "commit-1" },
  );
  await expect(journal.append(sessionId, 0, opening)).resolves.toMatchObject({
    type: "committed",
    projection: { sessionId, position: 1 },
  });

  const database = openDatabase(path);
  try {
    expect(database.prepare("SELECT introduced_position,introduced_index,turn_id FROM session_calls").get()).toEqual({
      introduced_position: 0,
      introduced_index: 7,
      turn_id: "turn-1",
    });
    expect(database.prepare("SELECT introduced_position,introduced_index FROM session_child_deliveries").get()).toEqual(
      {
        introduced_position: 0,
        introduced_index: 16,
      },
    );
    expect(database.prepare("SELECT next_commit_position,selected_turn_id FROM sessions").get()).toEqual({
      next_commit_position: 1,
      selected_turn_id: "turn-1",
    });
  } finally {
    database.close();
  }

  const settled = toRuntimeSessionCommit(
    transition([
      fact("effect.dispatched", {
        effectId: "effect-1",
        hostCapabilityDigest: "capability-1",
        hostExecutionId: "execution-1",
        hostIncarnation: "desktop-1",
      }),
      fact("effect.settled", { effectId: "effect-1", outcome: "completed", result: { ok: true } }),
      fact("attempt.settled", { attemptId: "attempt-1", outcome: "completed", output: { ok: true } }),
      fact("call.settled", {
        callId: "call-1",
        terminalAttemptId: "attempt-1",
        outcome: "completed",
        modelOutput: { type: "json", value: { ok: true } },
        output: { ok: true },
        resultProviderOptions: { model: { trace: "result" } },
      }),
      fact("task.ended", { taskId: "task-1", outcome: "completed" }),
      fact("model.settled", { modelRunId: "run-1", outcome: "completed", finishReason: "stop" }),
      fact("interaction.settled", { interactionId: "interaction-1", outcome: "accepted" }),
      fact("permission.revoked", { grantId: "grant-1", reason: "turn-ended" }),
      fact("context.settled", {
        changeId: "change-1",
        kind: "compaction",
        outcome: "completed",
        selects: { turnId: "turn-1" },
      }),
      fact("delivery.settled", { deliveryId: "delivery-1", turnId: "turn-1", outcome: "handled" }),
      fact("turn.settled", { turnId: "turn-1", outcome: "completed", reply: ["part-1"] }),
    ]),
    { at: "2026-12-02T00:00:02.000Z", commitId: "commit-2" },
  );
  await expect(journal.append(sessionId, 1, settled)).resolves.toMatchObject({ type: "committed" });
  await expect(journal.append(sessionId, 0, settled)).resolves.toMatchObject({ type: "already-committed" });
  await expect(journal.load(sessionId)).resolves.toMatchObject({ position: 2, view: { position: 2 } });

  const reopenedDatabase = openDatabase(path);
  try {
    expect(
      reopenedDatabase.prepare("SELECT settled_position,settled_index,outcome FROM session_call_results").get(),
    ).toEqual({
      settled_position: 1,
      settled_index: 3,
      outcome: "completed",
    });
    expect(
      reopenedDatabase
        .prepare(
          "SELECT ordinal,json_extract(provider_options_json,'$.model.trace') AS trace FROM session_content_parts",
        )
        .get(),
    ).toEqual({ ordinal: 0, trace: "content" });
    expect(
      reopenedDatabase
        .prepare(
          "SELECT ordinal,json_extract(input_schema_json,'$.raw') AS raw,json_extract(provider_options_json,'$.model.trace') AS trace FROM session_calls",
        )
        .get(),
    ).toEqual({ ordinal: 1, raw: 1, trace: "call" });
    expect(
      reopenedDatabase
        .prepare(
          "SELECT json_extract(model_output_json,'$.type') AS type,json_extract(model_output_json,'$.value.ok') AS ok,json_extract(provider_options_json,'$.model.trace') AS trace FROM session_call_results",
        )
        .get(),
    ).toEqual({ type: "json", ok: 1, trace: "result" });
    expect(
      reopenedDatabase.prepare("SELECT status,outcome,closed_position,closed_index FROM session_effects").get(),
    ).toEqual({
      status: "settled",
      outcome: "completed",
      closed_position: 1,
      closed_index: 1,
    });
    expect(reopenedDatabase.prepare("SELECT count(*) AS count FROM session_commits").get()?.count).toBe(2);
  } finally {
    reopenedDatabase.close();
    journal.close();
  }
});

it("starts and settles physical Turn ownership in the same transactions as its semantic Turn", async () => {
  const path = await directory("runtime-attempt-atomic-");
  const sessionId = "session-attempt";
  const turnId = "turn-attempt";
  const journal = new LocalJournal(path);
  createSession(journal, sessionId);
  const session = new StoredRuntimeSession(sessionId, journal);
  await session.startTurnAttempt(
    { at: "2026-12-02T00:00:01.000Z", commitId: "delivery-attempt" },
    {
      attemptEpoch: 0,
      historyRevision: 0,
      nextSettingsRevision: 1,
      operation: "delivery",
      ownerToken: "owner-attempt",
      settingsRevision: 1,
      startedAt: "2026-12-02T00:00:01.000Z",
      status: "running",
      turnId,
      workspaceGeneration: "0",
    },
    (view) =>
      admitAndReceive(view, {
        delivery: {
          deliveryId: "delivery-attempt",
          parts: [{ kind: "text", text: "run" }],
          principal: { id: "user", type: "user" },
          source: { channel: "chat" },
        },
        turnId,
      }),
  );
  let database = openDatabase(path);
  try {
    expect(
      database
        .prepare("SELECT json_extract(session_json, '$.title.text') AS title FROM sessions WHERE id=?")
        .get(sessionId)?.title,
    ).toBe("run");
    expect(database.prepare("SELECT status FROM session_turns WHERE id=?").get(turnId)?.status).toBe("running");
    expect(
      database.prepare("SELECT status,owner_token FROM session_turn_attempts WHERE turn_id=?").get(turnId),
    ).toEqual({ status: "running", owner_token: "owner-attempt" });
  } finally {
    database.close();
  }
  await session.settleTurnAttempt(
    { at: "2026-12-02T00:00:02.000Z", commitId: "turn-attempt:settled" },
    {
      attemptEpoch: 0,
      endedAt: "2026-12-02T00:00:02.000Z",
      status: "completed",
      turnId,
    },
    (view) => completeTurn(view, turnId),
  );
  database = openDatabase(path);
  try {
    expect(database.prepare("SELECT status,outcome FROM session_turns WHERE id=?").get(turnId)).toEqual({
      status: "settled",
      outcome: "completed",
    });
    expect(database.prepare("SELECT status,ended_at FROM session_turn_attempts WHERE turn_id=?").get(turnId)).toEqual({
      status: "completed",
      ended_at: "2026-12-02T00:00:02.000Z",
    });
  } finally {
    database.close();
    journal.close();
  }
});

it("persists a recovery boundary before replay and fences the replacement attempt", async () => {
  const path = await directory("runtime-recovery-boundary-");
  const sessionId = "session-recovery";
  const turnId = "turn-recovery";
  const journal = new LocalJournal(path);
  createSession(journal, sessionId);
  const session = new StoredRuntimeSession(sessionId, journal);
  await session.startTurnAttempt(
    { at: "2026-12-02T00:00:01.000Z", commitId: "recovery-turn-started" },
    {
      attemptEpoch: 0,
      historyRevision: 0,
      nextSettingsRevision: 1,
      operation: "delivery",
      ownerToken: "owner-before-crash",
      settingsRevision: 1,
      startedAt: "2026-12-02T00:00:01.000Z",
      status: "running",
      turnId,
      workspaceGeneration: "workspace-1",
    },
    (view) =>
      admitAndReceive(view, {
        delivery: {
          deliveryId: "delivery-recovery",
          parts: [{ kind: "text", text: "recover me" }],
          principal: { id: "user", type: "user" },
          source: { channel: "desktop" },
        },
        turnId,
      }),
  );
  journal.persistTurnRecoveryBoundary({
    settingsRevision: 1,
    sessionId,
    turnId,
    attemptEpoch: 0,
    stepIndex: -1,
    modelRunId: null,
    historyRevision: 1,
    sourceHistoryRevision: 1,
    sourceHistoryDigest: "history-1",
    instructionDigest: "instructions-1",
    toolCatalogDigest: "catalog-1",
    workspaceDigest: "workspace-1",
    compactorVersion: "compactor-1",
    remoteBinding: null,
    snapshot: {
      schemaVersion: 1,
      execution: {
        operation: "delivery",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
        pluginActivations: [],
        contextSourceDigest: "context",
        skills: [],
        activeSkillName: null,
        instructions: null,
        providerBinding: { id: "provider", model: "model", supportsImageInput: true },
      },
    },
  });

  const claimed = journal.claimRecoveryAttempt({
    sessionId,
    turnId,
    settingsRevision: 1,
    workspaceGeneration: "workspace-1",
    startedAt: "2026-12-02T00:00:02.000Z",
  });
  expect(claimed).toMatchObject({
    state: "claimed",
    token: 1,
    boundary: { attemptEpoch: 1, stepIndex: -1, sourceHistoryDigest: "history-1" },
  });
  await expect(
    session.forTurnAttempt(turnId, 0).transition({ at: "2026-12-02T00:00:03.000Z", commitId: "stale-writer" }, (view) =>
      SessionCommands.admitTurnInput(view, {
        turnId,
        deliveryId: "stale-delivery",
        mode: "follow-up",
        parts: [{ kind: "text", text: "stale" }],
        principal: { id: "user", type: "user" },
      }),
    ),
  ).rejects.toThrow("lost physical Turn ownership");
  await expect(
    session.transitionAfterTurnAttemptInterruption(
      { turnId, attemptEpoch: 0 },
      { at: "2026-12-02T00:00:03.500Z", commitId: "stale-recovery-refusal" },
      (view) =>
        failTurn(view, turnId, {
          code: "STALE_RECOVERY_REFUSAL",
          message: "must not beat the replacement owner",
        }),
    ),
  ).rejects.toThrow(RuntimeTurnAttemptOwnershipConflictError);
  await session
    .forTurnAttempt(turnId, 1)
    .transition({ at: "2026-12-02T00:00:04.000Z", commitId: "current-writer" }, (view) =>
      SessionCommands.admitTurnInput(view, {
        turnId,
        deliveryId: "current-delivery",
        mode: "follow-up",
        parts: [{ kind: "text", text: "current" }],
        principal: { id: "user", type: "user" },
      }),
    );
  expect((await session.load()).view.deliveries["stale-delivery"]).toBeUndefined();
  expect((await session.load()).view.deliveries["current-delivery"]?.status).toBe("admitted");
  expect(journal.latestTurnRecoveryBoundary(sessionId, turnId)).toMatchObject({
    attemptEpoch: 1,
    stepIndex: -1,
    toolCatalogDigest: "catalog-1",
  });

  const database = openDatabase(path);
  try {
    expect(
      database
        .prepare("SELECT attempt_epoch,status FROM session_turn_attempts WHERE turn_id=? ORDER BY attempt_epoch")
        .all(turnId),
    ).toEqual([
      { attempt_epoch: 0, status: "interrupted" },
      { attempt_epoch: 1, status: "running" },
    ]);
    expect(
      database
        .prepare(
          "SELECT attempt_epoch,boundary_ordinal,history_digest FROM session_turn_recovery_boundaries WHERE turn_id=? ORDER BY attempt_epoch",
        )
        .all(turnId),
    ).toEqual([
      { attempt_epoch: 0, boundary_ordinal: -1, history_digest: "history-1" },
      { attempt_epoch: 1, boundary_ordinal: -1, history_digest: "history-1" },
    ]);
  } finally {
    database.close();
    journal.close();
  }
});

it("refuses recovery without a durable boundary and interrupts the orphan", async () => {
  const path = await directory("runtime-recovery-missing-");
  const sessionId = "session-missing-boundary";
  const turnId = "turn-missing-boundary";
  const journal = new LocalJournal(path);
  createSession(journal, sessionId);
  const session = new StoredRuntimeSession(sessionId, journal);
  await session.startTurnAttempt(
    { at: "2026-12-02T00:00:01.000Z", commitId: "missing-boundary-turn-started" },
    {
      attemptEpoch: 0,
      historyRevision: 0,
      nextSettingsRevision: 1,
      operation: "delivery",
      ownerToken: "owner-without-boundary",
      settingsRevision: 1,
      startedAt: "2026-12-02T00:00:01.000Z",
      status: "running",
      turnId,
      workspaceGeneration: "workspace-1",
    },
    (view) =>
      admitAndReceive(view, {
        delivery: {
          deliveryId: "delivery-without-boundary",
          parts: [{ kind: "text", text: "do not replay blindly" }],
          principal: { id: "user", type: "user" },
        },
        turnId,
      }),
  );

  expect(
    journal.claimRecoveryAttempt({
      sessionId,
      turnId,
      settingsRevision: 1,
      workspaceGeneration: "workspace-1",
      startedAt: "2026-12-02T00:00:02.000Z",
    }),
  ).toMatchObject({
    state: "interrupted",
    token: 0,
    settlement: { status: "failed", error: { code: "RECOVERY_BOUNDARY_MISSING" } },
  });

  await session.transitionAfterTurnAttemptInterruption(
    { turnId, attemptEpoch: 0 },
    { at: "2026-12-02T00:00:03.000Z", commitId: "missing-boundary-recovery-refused" },
    (view) =>
      failTurn(view, turnId, {
        code: "DESKTOP_RECOVERY_REFUSED",
        message: "Turn has no durable recovery boundary; refusing to replay",
      }),
  );
  expect((await session.load()).view.turns[turnId]).toMatchObject({ status: "settled", outcome: "failed" });

  const database = openDatabase(path);
  try {
    expect(database.prepare("SELECT status,error_json FROM session_turn_attempts WHERE turn_id=?").get(turnId)).toEqual(
      {
        status: "interrupted",
        error_json: JSON.stringify({
          code: "RECOVERY_BOUNDARY_MISSING",
          message: "Turn has no durable recovery boundary; refusing to replay",
        }),
      },
    );
    expect(
      database.prepare("SELECT count(*) AS count FROM session_turn_attempts WHERE turn_id=?").get(turnId)?.count,
    ).toBe(1);
  } finally {
    database.close();
    journal.close();
  }
});

it("recovers an admitted Turn from its atomic attempt snapshot before the first model boundary", async () => {
  const path = await directory("runtime-admission-snapshot-");
  const sessionId = "session-admission-snapshot";
  const turnId = "turn-admission-snapshot";
  const journal = new LocalJournal(path);
  createSession(journal, sessionId);
  const session = new StoredRuntimeSession(sessionId, journal);
  await session.startTurnAttempt(
    { at: "2026-12-02T00:00:01.000Z", commitId: "admitted-before-boundary" },
    {
      attemptEpoch: 0,
      historyRevision: 0,
      nextSettingsRevision: 1,
      operation: "delivery",
      ownerToken: "owner-admission-snapshot",
      settingsRevision: 1,
      startedAt: "2026-12-02T00:00:01.000Z",
      status: "running",
      turnId,
      workspaceGeneration: "workspace-1",
      recoverySnapshot: {
        schemaVersion: 1,
        execution: {
          operation: "delivery",
          reasoningEffort: "medium",
          authorizationMode: "ask-for-approval",
          pluginActivations: [],
          contextSourceDigest: "context",
          skills: [],
          activeSkillName: null,
          instructions: null,
          providerBinding: { id: "provider", model: "model", supportsImageInput: true },
        },
      },
    },
    (view) =>
      admitAndReceive(view, {
        delivery: {
          deliveryId: "delivery-admission-snapshot",
          parts: [{ kind: "text", text: "resume me" }],
          principal: { id: "user", type: "user" },
        },
        turnId,
      }),
  );

  const claimed = journal.claimRecoveryAttempt({
    sessionId,
    turnId,
    settingsRevision: 1,
    workspaceGeneration: "workspace-1",
    startedAt: "2026-12-02T00:00:02.000Z",
  });
  expect(claimed).toMatchObject({
    state: "claimed",
    token: 1,
    boundary: { provisional: true, attemptEpoch: 1, snapshot: { execution: { operation: "delivery" } } },
  });
  journal.close();
});

it("fails closed on position, digest, identity, and obsolete schemas", async () => {
  const path = await directory("runtime-fencing-");
  const journal = new LocalJournal(path);
  createSession(journal, "session-1");
  const commit = toRuntimeSessionCommit(transition([fact("session.started", {})]), {
    at: "2026-12-02T00:00:01.000Z",
    commitId: "commit-1",
  });
  await expect(journal.append("session-1", 1, commit)).rejects.toThrow("position conflict");
  await expect(journal.append("session-1", 0, { ...commit, digest: "wrong" })).rejects.toThrow("digest is invalid");
  await journal.append("session-1", 0, commit);
  expect(journal.loadProjection("session-1", 0).view.session.status).toBe("new");
  const conflicting = toRuntimeSessionCommit(
    transition([fact("turn.started", { turnId: "turn-1", cause: { policy: "system" }, follows: null })]),
    { at: "2026-12-02T00:00:02.000Z", commitId: "commit-1" },
  );
  await expect(journal.append("session-1", 0, commit)).resolves.toMatchObject({ type: "already-committed" });
  await expect(journal.append("session-1", 0, conflicting)).rejects.toThrow("position conflict");
  await expect(journal.append("session-1", 1, conflicting)).rejects.toThrow("identity conflict");
  journal.close();

  const database = openDatabase(path);
  database.exec("PRAGMA user_version=12");
  database.close();
  expect(() => new LocalJournal(path)).toThrow("显式重置");

  const historical = openDatabase(path);
  historical.exec(`PRAGMA user_version=2; PRAGMA application_id=${0x52545632}`);
  historical.close();
  expect(() => new LocalJournal(path)).toThrow("显式重置");
});

it("advances only changed rows, preserves earlier reads and discards a rolled-back candidate", async () => {
  const path = await directory("runtime-incremental-");
  const journal = new LocalJournal(path);
  const other = new LocalJournal(path);
  const database = openDatabase(path);
  const sessionId = "incremental";
  const reader = new StoredRuntimeSession(sessionId, journal);
  const append = (writer: LocalJournal, position: number, id: string) =>
    writer.append(
      sessionId,
      position,
      toRuntimeSessionCommit(
        transition([
          ...(position === 0 ? [fact("session.started", {})] : []),
          fact("delivery.admitted", { deliveryId: id }),
        ]),
        { at: "2026-12-02T00:00:00.000Z", commitId: id },
      ),
    );
  try {
    createSession(journal, sessionId);
    const first = (await append(journal, 0, "first")).projection;
    database.exec(
      "CREATE TRIGGER forbid_rewrite BEFORE UPDATE ON session_deliveries BEGIN SELECT RAISE(ABORT, 'rewrote unrelated delivery'); END",
    );
    expect((await reader.load()).view).toBe(first.view);
    await append(other, 1, "second");
    database.exec(
      "CREATE TRIGGER fail_write BEFORE INSERT ON session_deliveries WHEN NEW.id='third' BEGIN SELECT RAISE(ABORT, 'projection failure'); END",
    );
    await expect(append(journal, 2, "third")).rejects.toThrow("projection failure");
    const recovered = (await reader.load()).view;
    expect(Object.keys(recovered.deliveries)).toEqual(["first", "second"]);
    expect(recovered.deliveries.first).toBe(first.view.deliveries.first);
    database.exec("DROP TRIGGER fail_write");
    await append(journal, 2, "third");
    expect(Object.keys(first.view.deliveries)).toEqual(["first"]);
    expect(Object.keys(other.loadProjection(sessionId, 1).view.deliveries)).toEqual(["first"]);
    expect(other.loadProjection(sessionId)).toEqual(journal.loadProjection(sessionId));
    database.prepare("DELETE FROM sessions WHERE id=?").run(sessionId);
    createSession(other, sessionId);
    await append(other, 0, "replacement");
    expect(() => journal.loadProjection(sessionId, 3)).toThrow("position is inconsistent");
    await append(other, 1, "replacement-2");
    await append(other, 2, "replacement-3");
    expect(Object.keys((await reader.load()).view.deliveries)).toEqual([
      "replacement",
      "replacement-2",
      "replacement-3",
    ]);
  } finally {
    database.close();
    other.close();
    journal.close();
  }
});
