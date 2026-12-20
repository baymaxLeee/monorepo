import assert from "node:assert/strict";
import test from "node:test";

import type { Tool, ToolExecutionOptions } from "ai";

import type { ExecutionEnvironment } from "../../context/environment.js";
import { ExecPolicy } from "../../exec-policy.js";
import { compilePermissionProfile } from "../../execution/policy/permissions.js";
import { StoredRuntimeSession } from "../../execution/session/session.js";
import { callRequested } from "../../harness/call-facts.js";
import { fact, transition } from "../../harness/session-machine/commit.js";
import { HostTransitions } from "../../harness/session-machine/host-transitions.js";
import {
  RuntimeSessionPositionConflictError,
  type AppendCommitResult,
  type CreateRuntimeSessionInput,
  type RuntimeSessionCommit,
  type RuntimeSessionRead,
  type RuntimeSessionSettings,
  type RuntimeSessionStore,
  type RuntimeTurnAttemptRecord,
  type RuntimeTurnAttemptSettlement,
} from "../../hosts/fenced/storage.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { isToolOutcome } from "../core/outcome.js";
import { createExecutionPlane, type ExecutionPlane } from "../orchestrator.js";
import { createToolManifests } from "./shell.js";

const environment = {
  id: "test",
  workspace: {
    root: "/project",
    access: "read-write",
    isolation: "direct",
    persistence: "host",
    externalSources: "unavailable",
  },
  network: { access: "public", protocols: ["http", "https"] },
  process: { shell: true, lifetime: "command", backgroundServices: "unsupported" },
  guidance: { delivery: "Use workspace links." },
  permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
} as const satisfies ExecutionEnvironment;

function executor() {
  return createExecutionPlane({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: compilePermissionProfile(":workspace", { workspaceRoots: ["/project"] }).profile,
    fileSystemPolicy: { workspaceRoot: "/project", workingDirectory: "/project" },
    execPolicy: new ExecPolicy(),
  });
}

function files() {
  return {
    readText: async () => ({ content: "hello\n", sha256: "a".repeat(64), bytes: 6 }),
    writeText: async (input: { path: string; content: string; mode: "create" | "overwrite" }) => ({
      path: input.path,
      sha256: "b".repeat(64),
      bytes: Buffer.byteLength(input.content),
      created: input.mode === "create",
    }),
    deleteFile: async () => undefined,
  };
}

function executable(manifests: ReturnType<typeof createToolManifests>, name: string) {
  const definition = manifests.find((manifest) => manifest.name === name)?.tool as Tool<unknown, unknown> | undefined;
  assert.ok(definition?.execute);
  return (input: unknown, options: ToolExecutionOptions<unknown>) => definition.execute!(input, options);
}

class MemoryRuntimeStore implements RuntimeSessionStore<SessionView> {
  private readonly view = emptySessionView();

  load(sessionId: string): Promise<RuntimeSessionRead<SessionView>> {
    return Promise.resolve({
      sessionId,
      currentSettingsRevision: 1,
      position: this.view.position,
      view: structuredClone(this.view),
    });
  }

  async append(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    if (expectedPosition !== this.view.position) {
      throw new RuntimeSessionPositionConflictError(sessionId, expectedPosition, this.view.position);
    }
    foldLine(this.view, commit.line, this.view.position);
    return { type: "committed", projection: await this.load(sessionId) };
  }

  appendForTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  appendAfterTurnAttemptInterruption(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  appendWithTurnAttempt(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    _attempt: RuntimeTurnAttemptRecord,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  appendWithTurnAttemptSettlement(
    sessionId: string,
    expectedPosition: number,
    commit: RuntimeSessionCommit,
    _settlement: RuntimeTurnAttemptSettlement,
  ): Promise<AppendCommitResult<SessionView>> {
    return this.append(sessionId, expectedPosition, commit);
  }

  createSession(_input: CreateRuntimeSessionInput): void {}

  appendSettings(_sessionId: string, expectedRevision: number, _settings: RuntimeSessionSettings): number {
    return expectedRevision + 1;
  }
}

async function executeDurably(
  executionPlane: ExecutionPlane,
  manifests: ReturnType<typeof createToolManifests>,
  name: string,
  input: unknown,
  callId: string,
) {
  const session = new StoredRuntimeSession(`session-${callId}`, new MemoryRuntimeStore());
  await session.transition({ at: "2026-12-03T00:00:00.000Z", commitId: `${callId}:requested` }, () =>
    transition([
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      callRequested({
        callId,
        capability: { kind: "tool", name },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input,
        ordinal: 0,
        owner: { turnId: "turn" },
      }),
    ]),
  );
  const policyRevision = "test-policy";
  const planned = await executionPlane.freezePlan((await session.load()).view, callId, policyRevision);
  assert.equal(planned.decision.type, "allow");
  const execution = new HostTransitions(
    session.forTurnAttempt("turn", 1),
    "turn",
    1,
    "catalog",
    policyRevision,
    "sandbox",
    "workspace",
    "ask-for-approval",
    environment,
  );
  const plan = {
    action: planned.action,
    authority: planned.authority,
    callId,
    effectClass: "write" as const,
    effectInput: { input: planned.input, toolName: name },
    operationId: callId,
    policy: policyRevision,
  };
  await execution.planCallExecution({ ...plan, decision: planned.decision });
  assert.equal((await execution.claimCallEffect(plan)).type, "claimed");
  const permit = await execution.permitCallExecution(plan);
  return executable(manifests, name)(planned.input, {
    toolInvocation: executionPlane.tools,
    context: undefined,
    executionPermit: permit,
    messages: [],
    toolCallId: callId,
  } as ToolExecutionOptions<unknown>);
}

test("execution hosts expose one authority request beside sandbox-backed shell and file manifests", () => {
  const manifests = createToolManifests({
    environment,
    run: async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" }),
    files: files(),
  });
  assert.deepEqual(
    manifests.map((manifest) => manifest.name),
    ["bash", "request_permissions", "read_file", "apply_patch", "write_file"],
  );
  assert.equal(manifests.find((manifest) => manifest.name === "read_file")?.planning.parallelizable, true);
  assert.equal(manifests.find((manifest) => manifest.name === "apply_patch")?.planning.parallelizable, undefined);
});

test("source refresh is an optional host capability", () => {
  const manifests = createToolManifests({
    environment: {
      ...environment,
      workspace: {
        ...environment.workspace,
        root: "/workspace",
        isolation: "ephemeral",
        persistence: "session",
        externalSources: "read-only",
      },
    },
    run: async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" }),
    files: files(),
    refreshSources: async () => ({ sources: [] }),
  });
  assert.deepEqual(
    manifests.map((manifest) => manifest.name),
    ["bash", "request_permissions", "read_file", "apply_patch", "write_file", "refresh_session_sources"],
  );
});

test("bash starts and resumes one retained terminal without a second model tool", async () => {
  const runtime = executor();
  const manifests = createToolManifests({
    environment,
    run: async (_input, _attempt, _options, io) => {
      const stdin = new Promise<string>((resolve) => {
        io.started(async (value) => resolve(value));
      });
      io.output("ready\n");
      io.output(await stdin);
      return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
    },
    files: files(),
  });
  const command = { command: "cat", tty: true, yield_time_ms: 250 };
  const started = await executeDurably(runtime, manifests, "bash", command, "start");
  assert.ok(isToolOutcome(started) && started.status === "completed");
  const sessionId = (started.data as { session_id?: number }).session_id;
  assert.equal(typeof sessionId, "number");
  const continuation = { session_id: sessionId!, stdin: "done\n", yield_time_ms: 250 };
  const unpermitted = await executable(manifests, "bash")(continuation, {
    toolCallId: "unpermitted",
    messages: [],
    context: undefined,
  });
  assert.ok(isToolOutcome(unpermitted) && !unpermitted.ok);
  assert.match(unpermitted.error.message, /execution permit/);
  const completed = await executeDurably(runtime, manifests, "bash", continuation, "continue");
  assert.ok(isToolOutcome(completed) && completed.status === "completed");
  assert.match(JSON.stringify(completed.data), /done/u);
  await runtime.close();
});

test("host callbacks cannot contradict the advertised environment", () => {
  assert.throws(
    () =>
      createToolManifests({
        environment,
        run: async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" }),
        files: files(),
        refreshSources: async () => ({ sources: [] }),
      }),
    /must match the advertised external source capability/,
  );
});

test("apply_patch reports exact committed changes when a later file mutation fails", async () => {
  const runtime = executor();
  const writes: string[] = [];
  const published = {
    file_id: "a".repeat(32),
    workspace_path: "published/first.txt",
    filename: "first.txt",
    title: "first.txt",
    media_type: "text/plain",
    updated: false,
    etag: '"cccccccccccccccccccccccccccccccc"',
  };
  const manifests = createToolManifests({
    environment,
    run: async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" }),
    files: {
      readText: async () => null,
      writeText: async (input) => {
        writes.push(input.path);
        if (input.path.endsWith("/second.txt")) throw new Error("second write failed");
        return {
          path: input.path,
          sha256: "c".repeat(64),
          files: [published],
          bytes: Buffer.byteLength(input.content),
          created: true,
        };
      },
      deleteFile: async () => undefined,
    },
  });
  const input = "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch";

  const result = await executeDurably(runtime, manifests, "apply_patch", input, "partial-patch");

  assert.ok(isToolOutcome(result) && result.status === "partial");
  assert.deepEqual(result.data, {
    files: [published],
    changes: [{ type: "add", path: "/project/first.txt", sha256: "c".repeat(64) }],
  });
  assert.deepEqual(writes, ["/project/first.txt", "/project/second.txt"]);
});

test("apply_patch preserves committed changes when cancellation fences the returned result", async () => {
  const runtime = executor();
  let committed = false;
  const manifests = createToolManifests({
    environment,
    run: async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" }),
    files: {
      readText: async () => null,
      writeText: async (input) => {
        committed = true;
        runtime.close();
        return {
          path: input.path,
          sha256: "d".repeat(64),
          bytes: Buffer.byteLength(input.content),
          created: true,
        };
      },
      deleteFile: async () => undefined,
    },
  });
  const input = "*** Begin Patch\n*** Add File: committed.txt\n+saved\n*** End Patch";

  const result = await executeDurably(runtime, manifests, "apply_patch", input, "cancelled-patch");

  assert.equal(committed, true);
  assert.ok(isToolOutcome(result) && result.status === "partial");
  assert.deepEqual(result.data, {
    changes: [{ type: "add", path: "/project/committed.txt", sha256: "d".repeat(64) }],
  });
  assert.match(result.error.message, /process 1 closed/u);
});
