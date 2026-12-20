import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { serve } from "@hono/node-server";
import {
  admitTurnOwner,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  canonicalDigest,
  SessionCommands,
  StoredRuntimeSession,
} from "@repo/runtime-core";
import { sessionModelHistoryDigest, transition } from "@repo/runtime-core/testing";
import { inArray } from "drizzle-orm";

import { createApp } from "../../src/bootstrap/sandbox-app.js";
import { getSandboxSettings } from "../../src/config/sandbox.js";
import { RunSandbox } from "../../src/infrastructure/host/adapters/cloud-sandbox.js";
import { workspaceContentDigest } from "../../src/infrastructure/host/context/model-context.js";
import { reconcileSandboxExecutions } from "../../src/infrastructure/host/runs/sandbox-executions.js";
import { closeSql, getDb, getSql } from "../../src/infrastructure/persistence/index.js";
import { releaseRunLease } from "../../src/infrastructure/persistence/ownership.js";
import {
  settleSessionTurnAttempt,
  parkTurnAttempt,
  persistTurnRecoveryBoundary,
  latestTurnRecoveryBoundary,
} from "../../src/infrastructure/persistence/physical.js";
import { sessions } from "../../src/infrastructure/persistence/schema.js";
import {
  listSessionFiles,
  releaseSessionFileClaims,
  getSessionFileForPreview,
} from "../../src/infrastructure/persistence/session-files.js";
import { PostgresRuntimeSessionJournal } from "../../src/infrastructure/persistence/session-journal.js";
import { Engine, resourceName } from "../../src/sandbox/engine.js";

test("delegated Cloud attempts share and publish one workspace", async (t) => {
  const settings = getSandboxSettings({
    ...process.env,
    ENVIRONMENT: "development",
    SANDBOX_BACKEND: "docker",
    SANDBOX_RUNTIME: "runc",
    SANDBOX_EGRESS_GATEWAY_URL: "unix:///run/egress/proxy.sock",
    SANDBOX_EGRESS_AUTH_SECRET: process.env.SANDBOX_EGRESS_AUTH_SECRET ?? "dev-sandbox-egress-auth-secret-0001",
  });
  const engine = new Engine(settings);
  const server = serve({ fetch: createApp(settings, engine).fetch, port: 0 });
  await new Promise<void>((resolve) => {
    server.once("listening", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  process.env.RUNTIME_SANDBOX_URL = `http://127.0.0.1:${address.port}`;
  try {
    for (const outcome of ["parked", "cancelled", "failed", "lost"] as const)
      await t.test(outcome, async (t) => {
        const snapshots = t.mock.method(engine, "snapshot");
        const journal = new PostgresRuntimeSessionJournal();
        const ids: string[] = [];
        const snapshot = {
          execution: {
            operation: "delivery",
            pluginActivations: [],
            contextSourceDigest: canonicalDigest({ client: null, media: [], memories: [], plugins: [], skills: [] }),
            activeSkillName: null,
            instructions: null,
            providerBinding: { id: "test", model: "test", supportsImageInput: false },
          },
        } as const;
        const open = async (sessionId: string) => {
          ids.push(sessionId);
          const session = new StoredRuntimeSession(sessionId, journal);
          await journal.createSession({
            sessionId,
            settings: {
              providerId: "test",
              model: "test",
              reasoningEffort: "medium",
              authorizationMode: "ask-for-approval",
            },
          });
          const owner = await admitTurnOwner(
            session,
            {
              deliveryId: randomUUID(),
              expectedRevision: 0,
              operation: "submit-message",
              principal: { type: "user", id: "test" },
              source: { channel: "chat" },
              parts: [{ kind: "text", text: "work" }],
            },
            { settingsRevision: 1, recoverySnapshot: snapshot },
          );
          assert.equal(owner.acquired, true);
          const { turnId } = owner.attempt;
          const sandbox = new RunSandbox({ runId: turnId, attemptEpoch: "1", sessionId });
          return { session, sandbox, turnId };
        };
        const rootId = randomUUID().replaceAll("-", "");
        try {
          const root = await open(rootId);
          const token = { sessionId: rootId, runId: root.turnId, attemptEpoch: 1n };
          const binding = async () => {
            const state = await root.session.load();
            return {
              historyRevision: state.position,
              historyDigest: sessionModelHistoryDigest(state.view),
              instructionDigest: canonicalDigest("instructions"),
              toolCatalogDigest: canonicalDigest("catalog"),
              workspaceDigest: await workspaceContentDigest(rootId),
              compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
              remoteBinding: null,
            };
          };
          const entry = await persistTurnRecoveryBoundary(token, {
            sessionId: rootId,
            ...(await binding()),
            snapshot,
          });
          const path = "/workspace/work/tool_test/notes.md";
          assert.equal((await root.sandbox.run({ command: "mkdir -p tool_test" })).exitCode, 0);
          await root.sandbox.writeTextFile({ path, content: "parent" });
          const input = { task_name: "worker", message: "edit", fork_turns: "none" } as const;
          await root.session
            .forTurnAttempt(root.turnId, 1)
            .transition({ at: new Date().toISOString(), commitId: "spawn-call" }, () =>
              transition([
                {
                  type: "model.requested",
                  data: { modelRunId: "model", owner: { turnId: root.turnId }, settingsRevision: 1 },
                },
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
          const rootGuest = await root.sandbox.ensure();
          const child = await open(childId);
          try {
            if (outcome === "failed") await child.sandbox.ensure();
            if (outcome !== "parked") {
              if (outcome === "lost") {
                await getSql()`UPDATE session_turn_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=${rootId}`;
              } else {
                await settleSessionTurnAttempt(
                  token,
                  outcome === "cancelled"
                    ? { status: "cancelled", reason: "stop" }
                    : { status: "failed", error: new Error("provider failed") },
                );
                await root.sandbox.dispose();
                await releaseRunLease(token);
              }
              await reconcileSandboxExecutions();
              assert.equal(snapshots.mock.callCount(), 0);
              const [execution] =
                await getSql()`SELECT state FROM session_turn_sandbox_executions WHERE session_id=${rootId}`;
              assert.equal(execution?.state, "detached");
            }
            assert.equal((await child.sandbox.ensure()).id, rootGuest.id);
            assert.equal(await child.sandbox.readTextFile({ path }), "parent");
            const edited = await child.sandbox.run({
              command: "cat tool_test/notes.md && printf '+child' >> tool_test/notes.md",
            });
            assert.equal(edited.exitCode, 0, edited.stderr);
            assert.equal(edited.stdout, "parent");
            if (outcome === "parked") {
              // A real PNG fixture keeps this storage / delegation test independent of public egress.
              const bytes = Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
                "base64",
              );
              const file = await child.sandbox.publishScreenshot(
                { toolCallId: "capture", filename: "view.png", bytes },
                new AbortController().signal,
              );
              assert.equal(file.workspace_path, "/workspace/work/screenshots/view.png");
              assert.equal((await getSessionFileForPreview(rootId, file.file_id)).editable, false);
              await root.sandbox.refresh();
              assert.equal(await root.sandbox.readTextFile({ path }), "parent+child");
            }
            await root.session.transition({ at: new Date().toISOString(), commitId: "worker-done" }, (view) =>
              SessionCommands.completeTaskAssignment(view, {
                taskId: "worker",
                deliveryId: "response",
                result: { outcome: "completed" },
              }),
            );
            await reconcileSandboxExecutions();
            assert.equal(snapshots.mock.callCount(), 0);
          } finally {
            await child.sandbox.dispose();
          }
          if (outcome === "parked") {
            assert.equal(await root.sandbox.readTextFile({ path }), "parent+child");
            await root.sandbox.dispose();
          } else {
            await reconcileSandboxExecutions();
            await reconcileSandboxExecutions();
          }
          assert.equal(snapshots.mock.callCount(), 1);
          const published = await binding();
          assert.notEqual(published.workspaceDigest, entry.workspaceDigest);
          if (outcome === "parked") {
            assert.equal(await parkTurnAttempt(token, published), true);
            assert.equal(
              (await latestTurnRecoveryBoundary(rootId, root.turnId)).workspaceDigest,
              published.workspaceDigest,
            );
          }
          const rootFiles = await listSessionFiles({ sessionId: rootId });
          const childFiles = await listSessionFiles({ sessionId: childId });
          assert.deepEqual(
            rootFiles.map((file) => file.workspace_path).sort(),
            outcome === "parked" ? ["/workspace/work/screenshots/view.png", path] : [path],
          );
          if (outcome === "parked") {
            assert.equal(childFiles.length, 1);
            const capture = childFiles[0]!;
            const copy = rootFiles.find((file) => file.workspace_path === capture.workspace_path)!;
            assert.notEqual(copy.id, capture.id);
            assert.equal(copy.asset_id, capture.asset_id);
            assert.equal(copy.revision_id, capture.revision_id);
          } else assert.deepEqual(childFiles, []);
        } finally {
          await engine.remove(resourceName({ session_id: rootId }));
          await getDb().transaction(async (tx) => {
            await releaseSessionFileClaims(tx, ids);
            await tx.delete(sessions).where(inArray(sessions.id, ids));
          });
        }
      });
  } finally {
    await closeSql();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});
