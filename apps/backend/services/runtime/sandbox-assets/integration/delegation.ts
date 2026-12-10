import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { serve } from "@hono/node-server";
import {
  admitAndReceive,
  canonicalDigest,
  SessionCommands,
  StoredRuntimeSession,
  transition,
} from "@repo/agent-runtime";
import { inArray } from "drizzle-orm";

import { RunSandbox } from "../../src/application/agent/adapters/cloud-sandbox.js";
import { resolveContextProjectionBinding } from "../../src/application/agent/context/model-context.js";
import {
  parkTurnAttempt,
  persistTurnRecoveryBoundary,
  latestTurnRecoveryBoundary,
} from "../../src/application/agent/runs/physical.js";
import { listSessionFiles, releaseSessionFileClaims } from "../../src/application/session-files.js";
import { createApp } from "../../src/bootstrap/sandbox-app.js";
import { getSandboxSettings } from "../../src/config/sandbox.js";
import { closeSql, getDb } from "../../src/infrastructure/persistence/index.js";
import { sessions } from "../../src/infrastructure/persistence/schema.js";
import { PostgresRuntimeSessionJournal } from "../../src/infrastructure/persistence/session-journal.js";
import { Engine, resourceName } from "../../src/sandbox/engine.js";

test("delegated Cloud attempts use the root's live working directory and persist it once", async () => {
  const settings = getSandboxSettings({
    ...process.env,
    ENVIRONMENT: "development",
    SANDBOX_BACKEND: "docker",
    SANDBOX_RUNTIME: "runc",
  });
  const engine = new Engine(settings);
  const server = serve({ fetch: createApp(settings, engine).fetch, port: 0 });
  await new Promise<void>((resolve) => {
    server.once("listening", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  process.env.RUNTIME_SANDBOX_URL = `http://127.0.0.1:${address.port}`;
  const journal = new PostgresRuntimeSessionJournal();
  const ids: string[] = [];
  const open = async (sessionId: string) => {
    ids.push(sessionId);
    const turnId = randomUUID();
    const session = new StoredRuntimeSession(sessionId, journal);
    await journal.createSession({
      sessionId,
      settings: { providerId: "test", model: "test", reasoningEffort: "medium", authorizationMode: "ask-for-approval" },
    });
    const at = new Date().toISOString();
    await session.startTurnAttempt(
      { commitId: turnId, at },
      {
        turnId,
        attemptEpoch: 1,
        ownerToken: randomUUID(),
        workspaceGeneration: "1",
        historyRevision: 0,
        nextSettingsRevision: 1,
        settingsRevision: 1,
        operation: "delivery",
        status: "running",
        startedAt: at,
      },
      (view) =>
        admitAndReceive(view, {
          turnId,
          delivery: { deliveryId: randomUUID(), parts: [{ kind: "text", text: "work" }] },
        }),
    );
    const sandbox = new RunSandbox({ runId: turnId, attemptEpoch: "1", sessionId });
    return { session, sandbox, turnId };
  };
  const rootId = randomUUID().replaceAll("-", "");
  try {
    const root = await open(rootId);
    const token = { sessionId: rootId, runId: root.turnId, attemptEpoch: 1n };
    const binding = async () => {
      const state = await root.session.load();
      return resolveContextProjectionBinding({
        sessionId: rootId,
        historyRevision: state.position,
        historyDigest: canonicalDigest(state.view),
        instructionDigest: canonicalDigest("instructions"),
        toolCatalogDigest: canonicalDigest("catalog"),
      });
    };
    const entry = await persistTurnRecoveryBoundary(token, {
      sessionId: rootId,
      ...(await binding()),
      snapshot: {
        schemaVersion: 1,
        execution: {
          operation: "delivery",
          reasoningEffort: "medium",
          authorizationMode: "ask-for-approval",
          pluginActivations: [],
          contextSourceDigest: canonicalDigest({ client: null, media: [], memories: [], plugins: [], skills: [] }),
          skills: [],
          activeSkillName: null,
          instructions: null,
          providerBinding: { id: "test", model: "test", supportsImageInput: false },
        },
      },
    });
    const path = "/workspace/work/tool_test/notes.md";
    assert.equal((await root.sandbox.run({ command: "mkdir -p tool_test" })).exitCode, 0);
    await root.sandbox.writeTextFile({ path, content: "parent" });
    const input = { task_name: "worker", message: "edit", fork_turns: "none" } as const;
    await root.session.transition({ at: new Date().toISOString(), commitId: "spawn-call" }, () =>
      transition([
        { type: "model.requested", data: { modelRunId: "model", owner: { turnId: root.turnId }, settingsRevision: 1 } },
        { type: "model.started", data: { attempt: 0, modelId: "test", modelRunId: "model" } },
        {
          type: "call.requested",
          data: {
            callId: "spawn",
            capability: { kind: "tool", name: "spawn_agent" },
            catalogRevision: "catalog",
            executionOwner: "runtime",
            input,
            inputDigest: canonicalDigest(input),
            ordinal: 0,
            owner: { modelRunId: "model" },
          },
        },
        { type: "model.settled", data: { modelRunId: "model", outcome: "completed" } },
      ]),
    );
    const childId = randomUUID();
    await root.session
      .forTurnAttempt(root.turnId, 1)
      .transition({ at: new Date().toISOString(), commitId: "spawn-task" }, (view) =>
        SessionCommands.startTask(view, {
          callId: "spawn",
          taskId: "worker",
          kind: "agent",
          name: input.task_name,
          child: { sessionId: childId, deliveryId: "assignment", name: input.task_name },
        }),
      );
    const child = await open(childId);
    try {
      assert.equal((await child.sandbox.ensure()).id, (await root.sandbox.ensure()).id);
      assert.equal(await child.sandbox.readTextFile({ path }), "parent");
      const edited = await child.sandbox.run({
        command: "cat tool_test/notes.md && printf '+child' >> tool_test/notes.md",
      });
      assert.equal(edited.exitCode, 0, edited.stderr);
      assert.equal(edited.stdout, "parent");
      await root.sandbox.refresh();
      assert.equal(await root.sandbox.readTextFile({ path }), "parent+child");
    } finally {
      await child.sandbox.dispose();
    }
    assert.equal(await root.sandbox.readTextFile({ path }), "parent+child");
    await root.sandbox.dispose();
    const published = await binding();
    await parkTurnAttempt(token, published);
    assert.notEqual(published.workspaceDigest, entry.workspaceDigest);
    assert.equal((await latestTurnRecoveryBoundary(rootId, root.turnId)).workspaceDigest, published.workspaceDigest);
    assert.deepEqual(
      (await listSessionFiles({ sessionId: rootId })).map((file) => file.workspace_path),
      [path],
    );
    assert.deepEqual(await listSessionFiles({ sessionId: childId }), []);
  } finally {
    await engine.remove(resourceName({ session_id: rootId }));
    await getDb().transaction(async (tx) => {
      for (const sessionId of ids) await releaseSessionFileClaims(tx, { sessionId });
      await tx.delete(sessions).where(inArray(sessions.id, ids));
    });
    await closeSql();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});
