import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createPluginSnapshot, type AgentPluginManifest, type ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { BrowserUnavailableError } from "@repo/agent-plugins/browser";
import { PluginManager } from "@repo/agent-product";
import { estimateTextTokens, modelTransportFailure } from "@repo/runtime-core";
import { estimateModelContextTokens } from "@repo/runtime-core/testing";
import { isToolUIPart, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { afterEach, describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";

import type { LocalEvent, LocalContextUsage } from "../contracts/bridge.generated";
import { LocalBrowserSandbox } from "../src/runtime/browser";
import * as localChrome from "../src/runtime/chrome";
import { type ModelCallInput, platformModelCall } from "../src/runtime/local-model";
import { defaultLocalPlugins } from "../src/runtime/local-plugins";
import { LocalSessionManager, type LocalSessionOptions } from "../src/runtime/session-manager";
import { LocalSandbox } from "../src/sandbox";
import { bindWorkspaceDirectory } from "../src/workspace-grants";

const finish: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
};
function reply(parts: LanguageModelV4StreamPart[]) {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (const part of parts) controller.enqueue(part);
      controller.enqueue(finish);
      controller.close();
    },
  });
}
const text = (delta = "已完成"): LanguageModelV4StreamPart[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta },
  { type: "text-end", id: "t" },
];
function pluginRequest(id: string, query?: string) {
  const toolName = query ? "tool_search" : "load_plugin";
  return reply([
    {
      type: "tool-call",
      toolName,
      toolCallId: query ? "find-" + query : "activate-" + id,
      input: JSON.stringify(query ? { query } : { id }),
    },
  ]);
}
function inspectionSkillCall(): LanguageModelV4StreamPart {
  return {
    type: "tool-call",
    toolCallId: "skill",
    toolName: "load_skill",
    input: JSON.stringify({ name: "doubaowork-i18n@builtin:i18n-inspect" }),
  };
}
const user = (value: string) => [{ type: "text" as const, text: value }];
const directories: string[] = [],
  runtimes: LocalSessionManager[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(
  call: LocalSessionOptions["call"],
  overrides: Partial<
    Pick<
      LocalSessionOptions,
      "config" | "emit" | "webSearch" | "media" | "pluginLoader" | "resolvePlugins" | "waitForModelRetry"
    >
  > = {},
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "local-agent-")));
  directories.push(directory);
  const workspace = join(directory, "project");
  await mkdir(workspace);
  const options: LocalSessionOptions = {
    principalId: "fixture-user",
    directory: join(directory, "state"),
    controlDirectories: [join(directory, "state")],
    supervisor: resolve(import.meta.dirname, "../dist/supervisor"),
    executable: process.execPath,
    fileWorker: resolve(import.meta.dirname, "../dist/file-worker.cjs"),
    config: vi.fn<LocalSessionOptions["config"]>(async (providerId, reasoningEffort) => ({
      providerId,
      binding: "a".repeat(64),
      supportsImageInput: true,
      reasoningEffort,
      model: providerId === "provider" ? "test" : providerId,
      contextWindow: 100_000,
      maxOutputTokens: 4000,
    })),
    resolvePlugins: defaultLocalPlugins,
    webSearch: async (input) => ({ query: input.query, untrusted: true, results: [] }),
    media: async () => {
      throw new Error("media generation was not expected");
    },
    call,
    emit() {},
    reportTaskError: vi.fn(),
    ...overrides,
  };
  const runtime = new LocalSessionManager(options);
  runtimes.push(runtime);
  const sessionSnapshot = await runtime.create(workspace, "provider", "medium", "ask-for-approval");
  return { runtime, sessionSnapshot, options };
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => {
    resolve = open;
  });
  return { promise, resolve };
}

async function done(runtime: LocalSessionManager, id: string) {
  await expect.poll(() => runtime.get(id).status, { timeout: 8000 }).not.toBe("running");
  return runtime.get(id);
}

function reviewedBashCall(): LocalSessionOptions["call"] {
  const call = vi.fn<LocalSessionOptions["call"]>();
  return call
    .mockImplementationOnce(async () =>
      reply([
        {
          type: "tool-call",
          toolCallId: "reviewed",
          toolName: "bash",
          input: JSON.stringify({ command: "rm -rf temporary-dir && printf x >> marker.txt" }),
        },
      ]),
    )
    .mockImplementation(async () => reply(text()));
}

function pendingApproval(sessionSnapshot: ReturnType<LocalSessionManager["get"]>) {
  for (const { parts } of sessionSnapshot.messages) {
    for (const part of parts) if (isToolUIPart(part) && part.state === "approval-requested") return part.approval.id;
  }
  throw new Error("missing approval");
}

function interactionFor(
  sessionSnapshot: ReturnType<LocalSessionManager["get"]>,
  predicate: (binding: (typeof sessionSnapshot.interactionBindings)[number]) => boolean,
) {
  const binding = sessionSnapshot.interactionBindings.find(predicate);
  if (!binding) throw new Error("missing projected Interaction binding");
  return binding;
}

async function submitApproval(
  runtime: LocalSessionManager,
  id: string,
  approved: boolean,
  binding = interactionFor(runtime.get(id), (candidate) => candidate.approvalOptions !== undefined),
) {
  return runtime.submitInteractionResponse(id, {
    sourceSessionId: binding.sourceSessionId,
    interactionId: binding.interactionId,
    subjectRevision: binding.subjectRevision,
    idempotencyKey: binding.idempotencyKey,
    value: { optionId: approved ? binding.approvalOptions!.acceptOptionId : binding.approvalOptions!.declineOptionId },
  });
}

async function submitClientOutput(runtime: LocalSessionManager, id: string, toolCallId: string, data: unknown) {
  const binding = interactionFor(runtime.get(id), (candidate) => candidate.toolCallId === toolCallId);
  return runtime.submitInteractionResponse(id, {
    sourceSessionId: binding.sourceSessionId,
    interactionId: binding.interactionId,
    subjectRevision: binding.subjectRevision,
    idempotencyKey: binding.idempotencyKey,
    value: { data: data as never },
  });
}

function docsSnapshot(
  authorization = "Bearer desktop-secret",
  digest = `sha256:${"a".repeat(64)}`,
): ResolvedTurnPluginSnapshot {
  const manifest: AgentPluginManifest = {
    schemaVersion: 1,
    id: "docs@external",
    version: "1.0.0",
    digest,
    displayName: "Docs",
    description: "External document search",
    source: "external-mcp",
    trust: "unverified",
    mcpServers: [
      {
        name: "docs",
        tools: [
          {
            name: "search",
            description: "Search documents",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            policy: { capability: "external", effect: "read", trust: "open-world", execution: "inline" },
            planning: { summary: "Search knowledge" },
          },
        ],
        url: "https://docs.example/mcp",
      },
    ],
  };
  return createPluginSnapshot(
    [{ manifest }],
    [{ pluginId: manifest.id, serverName: "docs", headers: { Authorization: authorization } }],
  );
}

describe.skipIf(process.platform !== "darwin")("local assistant owns execution and recovery", () => {
  it("returns a full-access escalation denial to the model without starting a command or opening approval", async () => {
    const call = vi
      .fn<LocalSessionOptions["call"]>()
      .mockImplementationOnce(async () =>
        reply([
          {
            type: "tool-call",
            toolName: "bash",
            toolCallId: "escalated",
            input: JSON.stringify({
              command: "printf unexpected > marker",
              sandbox_permissions: "require_escalated",
              justification: "Allow writing a marker?",
            }),
          },
        ]),
      )
      .mockImplementation(async () => reply(text()));
    const {
      runtime,
      sessionSnapshot: { id, workspace },
    } = await fixture(call);
    await runtime.setAuthorizationMode(id, "full-access");
    await runtime.send(id, user("check permissions"), randomUUID());
    expect((await done(runtime, id)).status).toBe("idle");
    const { calls, interactions, attempts, effects } = runtime.journal.loadProjection(id).view;
    expect(existsSync(join(workspace, "marker"))).toBe(false);
    expect(calls.escalated).toMatchObject({
      outcome: "rejected",
      error: { code: "TOOL_EXECUTION_DENIED" },
      modelOutput: { type: "execution-denied", reason: expect.stringMatching(/never.*escalated/i) },
    });
    for (const table of [interactions, attempts, effects]) expect(Object.keys(table)).toHaveLength(0);
    expect(call).toHaveBeenCalledTimes(2);
    const results = call.mock.calls[1]![0].options.prompt.filter((message) => message.role === "tool");
    expect(JSON.stringify(results)).toMatch(/never.*escalated/i);
  });

  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  it.skipIf(!existsSync(chrome))(
    "renders a local page with variable-invoked Chrome after one escalation",
    async () => {
      const command = [
        `CH="${chrome}"`,
        '"$CH" --headless --no-first-run --disable-background-networking --user-data-dir="$PWD/profile" --window-size=640,480 --screenshot="$PWD/shot.png" "file://$PWD/preview.html"',
      ].join("\n");
      const call = vi
        .fn<LocalSessionOptions["call"]>()
        .mockImplementationOnce(async () =>
          reply([
            {
              type: "tool-call",
              toolName: "bash",
              toolCallId: "create-page",
              input: JSON.stringify({
                command: 'P=/usr/bin/printf\n"$P" "%s" "<body>Local preview</body>" > preview.html',
              }),
            },
          ]),
        )
        .mockImplementationOnce(async () =>
          reply([
            {
              type: "tool-call",
              toolName: "bash",
              toolCallId: "screenshot",
              input: JSON.stringify({
                command,
                sandbox_permissions: "require_escalated",
                justification: "Render the local test page with Chrome",
                yield_time_ms: 30_000,
              }),
            },
          ]),
        )
        .mockImplementation(async () => reply(text()));
      const {
        runtime,
        sessionSnapshot: { id, workspace },
      } = await fixture(call);
      await runtime.send(id, user("render the local page"), randomUUID());
      await expect.poll(() => runtime.get(id).status, { timeout: 10_000 }).toBe("waiting");
      expect(JSON.stringify(call.mock.calls[0]![0].options.prompt)).toMatch(/require_escalated.*Chrome.*--headless/u);
      expect(interactionFor(runtime.get(id), (b) => b.status === "open").toolCallId).toBe("screenshot");
      expect(await readFile(join(workspace, "preview.html"), "utf8")).toBe("<body>Local preview</body>");
      expect(existsSync(join(workspace, "shot.png"))).toBe(false);
      await submitApproval(runtime, id, true);
      await expect.poll(() => runtime.get(id).status, { timeout: 30_000 }).toBe("idle");
      const { calls, interactions } = runtime.journal.loadProjection(id).view;
      expect(Object.values(interactions)).toHaveLength(1);
      expect(calls.screenshot).toMatchObject({ outcome: "completed", output: { data: { exit_code: 0 } } });
      const png = await readFile(join(workspace, "shot.png"));
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([640, 480]);
    },
    45_000,
  );
  it("publishes an idle policy change exactly once to other clients", async () => {
    const events: LocalEvent[] = [];
    const { runtime, sessionSnapshot } = await fixture(async () => reply(text()), {
      emit: (event) => events.push(event),
    });
    await runtime.send(sessionSnapshot.id, user("first"), randomUUID());
    await done(runtime, sessionSnapshot.id);
    events.length = 0;
    await runtime.setAuthorizationMode(sessionSnapshot.id, "risk-based-approval");
    await runtime.setAuthorizationMode(sessionSnapshot.id, "risk-based-approval");
    expect(events.filter((event) => event.type === "session-updated")).toMatchObject([
      { sessionSnapshot: { id: sessionSnapshot.id, authorizationMode: "risk-based-approval" } },
    ]);
  });

  it("refuses to bind a draft to a missing or redirected project after authorization", async () => {
    const { runtime, sessionSnapshot, options } = await fixture(async () => reply(text()));
    const { workspace } = sessionSnapshot;
    const create = () => runtime.create(workspace, "provider", "medium", "ask-for-approval");
    await rm(workspace, { recursive: true });
    await expect(create()).rejects.toThrow("请重新选择项目");
    await symlink(options.directory, workspace);
    await expect(create()).rejects.toThrow("请重新选择项目");
    expect(runtime.store.list().items).toEqual([]);
  });

  it("discards only untouched sessions and protects concurrent first input", async () => {
    const {
      runtime,
      sessionSnapshot: { id, workspace },
    } = await fixture(async () => reply(text()));
    const empty = await runtime.create(workspace, "provider", "medium", "ask-for-approval");
    const stagedFile = await runtime.importAttachment(empty.id, "draft.txt", Buffer.from("test"));
    expect(await runtime.discardEmpty(empty.id)).toBe(true);
    expect(existsSync(stagedFile)).toBe(false);
    expect(runtime.store.has(empty.id)).toBe(false);
    expect(runtime.store.list().items).toHaveLength(0);
    expect(runtime.journal.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
    const first = runtime.send(id, user("first"), randomUUID());
    expect(await runtime.discardEmpty(id)).toBe(false);
    await first;
    await done(runtime, id);
    expect(await runtime.discardEmpty(id)).toBe(false);
    expect(runtime.get(id).messages[0]?.role).toBe("user");
  });

  it("rolls back the journal when local metadata cannot be created", async () => {
    const { runtime, sessionSnapshot, options } = await fixture(async () => reply(text()));
    const db = runtime.journal.db;
    const sessions = db.prepare("SELECT id FROM sessions");
    const before = sessions.all();
    db.exec(`CREATE TEMP TRIGGER fail_metadata BEFORE INSERT ON host_sessions
      BEGIN SELECT RAISE(ABORT, 'metadata unavailable'); END;`);
    await expect(runtime.send(sessionSnapshot.id, user("first"), randomUUID())).rejects.toThrow("metadata unavailable");
    expect(sessions.all()).toEqual(before);
    expect(options.config).toHaveBeenCalledTimes(1);
    db.exec("DROP TRIGGER fail_metadata");
    await runtime.send(sessionSnapshot.id, user("retry"), randomUUID());
    await done(runtime, sessionSnapshot.id);
    expect(options.config).toHaveBeenCalledTimes(2);
    expect(sessions.all()).toHaveLength(1);
    expect(runtime.get(sessionSnapshot.id).messages[0]?.parts).toEqual(user("retry"));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps completed assistant ratings in the local partition and deletes them with the session", async () => {
    const {
      runtime,
      sessionSnapshot: { id },
      options,
    } = await fixture(async () => reply(text()));
    await runtime.send(id, user("rate"), randomUUID());
    const snapshot = await done(runtime, id);
    const assistant = snapshot.messages.find((m) => m.role === "assistant")!;
    expect(assistant).toBeDefined();
    expect(() => runtime.setFeedback(id, snapshot.messages[0]!.id, "up")).toThrow();
    runtime.setFeedback(id, assistant.id, "up");
    expect(runtime.listFeedback(id)).toEqual({ ratings: { [assistant.id]: "up" } });
    runtimes.splice(runtimes.indexOf(runtime), 1);
    await runtime.close();
    const reopened = new LocalSessionManager(options);
    runtimes.push(reopened);
    expect(reopened.listFeedback(id)).toEqual({ ratings: { [assistant.id]: "up" } });
    reopened.setFeedback(id, assistant.id, "down");
    expect(reopened.listFeedback(id)).toEqual({ ratings: { [assistant.id]: "down" } });
    reopened.setFeedback(id, assistant.id, null);
    expect(reopened.listFeedback(id)).toEqual({ ratings: {} });
    reopened.setFeedback(id, assistant.id, "up");
    await reopened.remove(id);
    expect(reopened.store.listFeedback(id)).toEqual({ ratings: {} });
  });
  it("isolates a journal replay failure to its session on worker startup", async () => {
    const f = await fixture(async () => reply(text()));
    const broken = f.sessionSnapshot;
    const healthy = await f.runtime.create(broken.workspace, "provider", "medium", "ask-for-approval");
    for (const { id } of [broken, healthy]) {
      await f.runtime.send(id, user("hello"), randomUUID());
      await done(f.runtime, id);
    }
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    await f.runtime.close();
    const db = new DatabaseSync(join(f.options.directory, "local.sqlite"));
    db.prepare("UPDATE session_commits SET digest = 'wrong' WHERE session_id = ? AND position = 0").run(broken.id);
    db.close();
    const events: LocalEvent[] = [];
    const reopened = new LocalSessionManager({ ...f.options, emit: (event) => events.push(event) });
    runtimes.push(reopened);
    await expect.poll(() => events.filter((event) => event.type === "runtime-error").length).toBe(1);
    expect(reopened.store.projects()).toEqual([healthy.workspace]);
    expect(reopened.store.list().items.map(({ id }) => id)).toContain(healthy.id);
    expect(reopened.get(healthy.id).messages.length).toBeGreaterThan(0);
    expect(() => reopened.get(broken.id)).toThrow(/corrupt/);
  });

  it("recovers after deletion committed before attachment and metadata cleanup", async () => {
    const f = await fixture(async () => reply(text()));
    const id = f.sessionSnapshot.id;
    const live = await f.runtime.create(f.sessionSnapshot.workspace, "provider", "medium", "ask-for-approval");
    await f.runtime.send(id, user("delete"), randomUUID());
    await done(f.runtime, id);
    await f.runtime.send(live.id, user("keep"), randomUUID());
    await done(f.runtime, live.id);
    const attachments = join(f.options.directory, "attachments", id);
    await mkdir(attachments, { recursive: true });
    await writeFile(join(attachments, "file"), "partial deletion");
    f.runtime.journal.deleteSessionTree(id);
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const saved = await f.runtime.importAttachment(live.id, "keep.txt", Buffer.from("keep"));
    await f.runtime.close();

    // A worker may die between staging an attachment and admitting the first message.
    const orphan = join(f.options.directory, "attachments", randomUUID());
    await mkdir(orphan);
    await writeFile(join(orphan, "uncommitted.txt"), "draft");
    const reopened = new LocalSessionManager(f.options);
    runtimes.push(reopened);
    await expect.poll(() => reopened.store.has(id)).toBe(false);
    await expect.poll(() => existsSync(orphan)).toBe(false);
    expect(await readFile(saved, "utf8")).toBe("keep");
    expect(reopened.get(live.id).id).toBe(live.id);
    await expect(readFile(join(attachments, "file"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("publishes context usage only from the shared context engine", async () => {
    const events: LocalEvent[] = [];
    const f = await fixture(async () => reply(text()), { emit: (event) => events.push(event) });

    await f.runtime.send(f.sessionSnapshot.id, user("hello"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");

    const usage = events.flatMap<LocalContextUsage>((event) =>
      event.type === "stream" && event.chunk?.type === "data-context-usage"
        ? [event.chunk.data as LocalContextUsage]
        : [],
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ estimated: true, compacted: false });
    expect(usage[0]!.usedTokens).toBeGreaterThan(10);
  });

  it("publishes the durable delivery and its segment together at the first running event", async () => {
    let first: ReturnType<LocalSessionManager["openStream"]> | undefined;
    const { runtime, sessionSnapshot } = await fixture(async () => reply(text()), {
      emit(event) {
        if (!first && event.type === "session-updated" && event.sessionSnapshot.status === "running") {
          expectTypeOf<
            Extract<keyof typeof event.sessionSnapshot, "messages" | "historyCursor" | "branches">
          >().toBeNever();
          expect(event.sessionSnapshot).not.toHaveProperty("messages");
          expect(event.sessionSnapshot).not.toHaveProperty("branches");
          expect(event.sessionSnapshot).not.toHaveProperty("historyCursor");
          first = runtime.openStream(event.sessionSnapshot.id);
        }
      },
    });
    const segment = await runtime.send(sessionSnapshot.id, user("first"), "prompt");
    expect(runtime.store.snapshot(sessionSnapshot.id).messages[0]?.id).toBe("prompt");
    expect(first?.sessionSnapshot.messages[0]?.id).toBe("prompt");
    expect(first?.segment?.id).toBe(segment);
    expect(runtime.get(sessionSnapshot.id).title).toBe("first");
    await done(runtime, sessionSnapshot.id);
  });

  it("drains admission before shutdown and grants only one concurrent send an attempt", async () => {
    const { runtime, options, sessionSnapshot } = await fixture(async () => reply(text()));
    const accepted = runtime.send(sessionSnapshot.id, user("first"), "first");
    const rejected = Array.from({ length: 15 }, (_, index) =>
      runtime.send(sessionSnapshot.id, user(`rejected-${index}`), `rejected-${index}`),
    );
    const closing = runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    await Promise.all(rejected.map((request) => expect(request).rejects.toThrow()));
    await accepted;
    await closing;
    const db = new DatabaseSync(join(options.directory, "local.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT status FROM session_turn_attempts WHERE session_id=?").all(sessionSnapshot.id)).toEqual(
        [{ status: "interrupted" }],
      );
    } finally {
      db.close();
    }
    const reopened = new LocalSessionManager(options);
    runtimes.push(reopened);
    await done(reopened, sessionSnapshot.id);
    expect(
      reopened
        .get(sessionSnapshot.id)
        .messages.filter((message) => message.role === "user")
        .map((message) => message.id),
    ).toEqual(["first"]);
  });

  it("finishes and journals a response after more than 16 MiB of live UI chunks", async () => {
    const delta = "x".repeat(1024 * 1024);
    let liveDeltas = 0;
    let lastLiveIndex = -1;
    let endIndex: number | undefined;
    let projectedDeltas = 0;
    const call = vi.fn<LocalSessionOptions["call"]>(async () =>
      reply([
        { type: "text-start", id: "long" },
        ...Array.from({ length: 17 }, () => ({ type: "text-delta" as const, id: "long", delta })),
        { type: "text-end", id: "long" },
      ]),
    );
    const { runtime, sessionSnapshot, options } = await fixture(call, {
      emit(event) {
        if (event.type !== "stream") return;
        if (event.chunk?.type === "text-delta") liveDeltas++;
        if (event.chunk === null) endIndex = event.index;
        else lastLiveIndex = event.index;
        if (event.chunk?.type === "text-end") {
          const segment = runtime.openStream(sessionSnapshot.id).segment!;
          projectedDeltas = segment.chunks.filter((chunk) => chunk.type === "text-delta").length;
          expect(segment.nextIndex).toBe(event.index + 1);
        }
      },
    });
    await runtime.send(sessionSnapshot.id, user("long response"), randomUUID());
    const completed = await done(runtime, sessionSnapshot.id);
    expect(completed.error).toBeNull();
    expect(completed.status).toBe("idle");
    expect(call).toHaveBeenCalledTimes(1);
    expect(liveDeltas).toBe(17);
    expect(projectedDeltas).toBe(1);
    expect(endIndex).toBe(lastLiveIndex + 1);
    expect(runtime.openStream(sessionSnapshot.id).segment).toBeNull();
    await runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const reopened = new LocalSessionManager(options);
    runtimes.push(reopened);
    const part = reopened
      .get(sessionSnapshot.id)
      .messages.at(-1)
      ?.parts.find((part) => part.type === "text");
    expect(part?.text.length).toBe(17 * delta.length);
  });

  it("returns an invalid tool input to the model while its valid sibling executes once", async () => {
    const search = vi.fn(async ({ query }: { query: string }) => ({ query, untrusted: true as const, results: [] }));
    let steps = 0;
    const { runtime, sessionSnapshot } = await fixture(
      async (request) => {
        if (steps++ === 0)
          return reply([
            { type: "tool-call", toolName: "bash", toolCallId: "bad-command", input: '{"cmd":42}' },
            { type: "tool-call", toolName: "ask_user", toolCallId: "invalid", input: '{"unexpected":true}' },
            { type: "tool-call", toolName: "web_search", toolCallId: "valid", input: '{"query":"example"}' },
          ]);
        expect(request.options.prompt).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: "tool",
              content: expect.arrayContaining([
                expect.objectContaining({
                  toolCallId: "bad-command",
                  output: expect.objectContaining({ type: "error-text" }),
                }),
                expect.objectContaining({
                  toolCallId: "invalid",
                  output: expect.objectContaining({ type: "error-text" }),
                }),
                expect.objectContaining({ toolCallId: "valid" }),
              ]),
            }),
          ]),
        );
        return reply(text());
      },
      { webSearch: search },
    );
    await runtime.send(sessionSnapshot.id, user("test batch"), randomUUID());
    const completed = await done(runtime, sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(steps).toBe(2);
    expect(search).toHaveBeenCalledTimes(1);
    expect(completed.messages.at(-1)?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolCallId: "bad-command", state: "output-error", input: { cmd: 42 } }),
        expect.objectContaining({ toolCallId: "invalid", state: "output-error" }),
        expect.objectContaining({ toolCallId: "valid", state: "output-available" }),
      ]),
    );
  });

  it("streams web search sources and restores them from the local journal", async () => {
    const url = "https://docs.astro.build/en/install-and-setup/";
    const live: unknown[] = [];
    const frames: UIMessageChunk[] = [];
    let calls = 0;
    const { runtime, sessionSnapshot, options } = await fixture(
      async () =>
        calls++ === 0
          ? reply([
              {
                type: "tool-call",
                toolName: "web_search",
                toolCallId: "search",
                input: JSON.stringify({ query: "Astro" }),
              },
            ])
          : reply(text()),
      {
        webSearch: async ({ query }) => ({
          query,
          untrusted: true,
          results: [{ title: "Install Astro", url, snippet: "Guide", published_date: null, score: null }],
        }),
        emit: (event) => {
          if (event.type === "stream" && event.chunk) frames.push(event.chunk);
          if (event.type === "stream" && event.chunk?.type === "source-url") live.push(event.chunk);
        },
      },
    );
    await runtime.send(sessionSnapshot.id, user("Search for Astro"), randomUUID());
    const completed = await done(runtime, sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(live).toEqual([expect.objectContaining({ type: "source-url", url, title: "Install Astro" })]);
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const frame of frames) controller.enqueue(frame);
        controller.close();
      },
    });
    let visible: UIMessage | undefined;
    for await (const message of readUIMessageStream({ stream, terminateOnError: true })) visible = message;
    expect(JSON.parse(JSON.stringify(visible))).toEqual(JSON.parse(JSON.stringify(completed.messages.at(-1))));
    expect(frames.findIndex((chunk) => chunk.type === "tool-output-available")).toBeLessThan(
      frames.findLastIndex((chunk) => chunk.type === "start-step"),
    );

    await runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const reopened = new LocalSessionManager(options);
    runtimes.push(reopened);
    expect(reopened.get(sessionSnapshot.id).messages.at(-1)?.parts).toEqual(expect.arrayContaining(live));
  });

  it("keeps edited prompts and regenerated answers selectable after reopening and forks the selected path", async () => {
    const { runtime, sessionSnapshot, options } = await fixture(async () => reply(text()));
    const prompt = randomUUID();
    await runtime.send(sessionSnapshot.id, user("原问题"), prompt);
    const original = (await done(runtime, sessionSnapshot.id)).messages;
    const first = original.at(-1)!.id;
    await runtime.changeHistory(sessionSnapshot.id, first, { type: "regenerate", target: first });
    const regenerated = await done(runtime, sessionSnapshot.id);
    const regeneratedPrompt = regenerated.messages[0]!.id;
    const second = regenerated.messages.at(-1)!.id;
    expect(regenerated.messages.map((m) => m.id)).toEqual([regeneratedPrompt, second]);
    expect(regenerated.messages[0]?.parts).toEqual(user("原问题"));
    expect(regenerated.branches[0]?.candidates.map((c) => c.message_id)).toEqual([first, second]);
    await expect(runtime.changeHistory(sessionSnapshot.id, first, { type: "select", target: first })).rejects.toThrow(
      "历史已变化",
    );
    await runtime.changeHistory(sessionSnapshot.id, second, {
      type: "edit",
      target: regeneratedPrompt,
      parts: user("新问题"),
    });
    const edited = await done(runtime, sessionSnapshot.id);
    expect(edited.messages[0]?.parts).toEqual(user("新问题"));
    await runtime.changeHistory(sessionSnapshot.id, edited.messages.at(-1)!.id, { type: "select", target: second });
    await runtime.changeHistory(sessionSnapshot.id, second, { type: "select", target: first });
    const fork = await runtime.forkSession(sessionSnapshot.id, first);
    expect(runtime.journal.loadProjection(fork).position).toBe(1);
    const forked = runtime.get(fork).messages;
    expect(forked).toEqual(
      original.map((message) =>
        message.role === "assistant"
          ? { ...message, metadata: { fork: { conversationId: sessionSnapshot.id, messageId: message.id } } }
          : message,
      ),
    );
    await runtime.send(fork, user("继续处理"), randomUUID());
    const continued = (await done(runtime, fork)).messages;
    expect(continued.slice(0, -2)).toEqual(forked);
    expect(continued.slice(-2).map((message) => message.role)).toEqual(["user", "assistant"]);
    await runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const reopened = new LocalSessionManager(options);
    runtimes.push(reopened);
    expect(reopened.get(sessionSnapshot.id).messages).toEqual(original);
    expect(reopened.get(sessionSnapshot.id).branches).toHaveLength(2);
    expect(reopened.get(fork).messages).toEqual(continued);
  });

  it("retries a connection-only model failure three times and reports recovery", async () => {
    let calls = 0;
    const events: LocalEvent[] = [];
    const f = await fixture(
      async () => {
        calls++;
        if (calls > 3) return reply(text());
        return new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({
              type: "error",
              error: {
                code: "model_connection_failed",
                message: "模型连接被重置",
                retryable: true,
                reason: "connection_reset",
              },
            });
            controller.close();
          },
        });
      },
      { emit: (event) => events.push(event), waitForModelRetry: async () => {} },
    );

    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(calls).toBe(4);
    expect(
      events.flatMap((event) =>
        event.type === "stream" && event.chunk?.type === "data-model-retry" ? [event.chunk.data] : [],
      ),
    ).toEqual([
      { state: "retrying", attempt: 1, maxAttempts: 5, reason: "connection_reset" },
      { state: "retrying", attempt: 2, maxAttempts: 5, reason: "connection_reset" },
      { state: "retrying", attempt: 3, maxAttempts: 5, reason: "connection_reset" },
      { state: "recovered", attempt: 3, maxAttempts: 5, reason: "connection_reset" },
    ]);
  });

  it("finishes a quota refusal as a warning and accepts the next explicit request", async () => {
    const events: LocalEvent[] = [];
    const message = "当前可用 AI token 额度为 157,290，不足以预留本次请求。";
    const call = vi
      .fn<LocalSessionOptions["call"]>()
      .mockResolvedValueOnce(
        reply([
          {
            type: "error",
            error: { code: "USER_TOKEN_QUOTA_EXCEEDED", message, retryable: false, reason: "quota" },
          },
        ]),
      )
      .mockImplementation(async () => reply(text()));
    const f = await fixture(call, { emit: (event) => events.push(event) });
    const id = f.sessionSnapshot.id;
    await f.runtime.send(id, user("first"), randomUUID());
    const snapshot = await done(f.runtime, id);
    const notice = { level: "warning", code: "USER_TOKEN_QUOTA_EXCEEDED", message };
    expect(snapshot).toMatchObject({ status: "idle", error: null });
    expect(snapshot.messages.at(-1)?.metadata).toMatchObject({ notice });
    expect(f.runtime.journal.loadProjection(id).view.turns[snapshot.turnId!]!.outcome).toBe("failed");
    expect(
      events.filter(
        (event) => event.type === "runtime-error" || (event.type === "stream" && event.chunk?.type === "error"),
      ),
    ).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream",
        chunk: expect.objectContaining({
          type: "finish",
          finishReason: "other",
          messageMetadata: expect.objectContaining({ notice }),
        }),
      }),
    );
    expect(call).toHaveBeenCalledOnce();
    await f.runtime.send(id, user("continue"), randomUUID());
    const resumed = await done(f.runtime, id);
    expect(resumed.status).toBe("idle");
    expect(resumed.messages.find((item) => item.id === snapshot.turnId)?.metadata).toMatchObject({ notice });
    expect(resumed.messages.at(-1)?.metadata).not.toHaveProperty("notice");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("keeps a quota refusal on the last retry distinct from a rate limit", async () => {
    const send = vi.fn(async () =>
      Response.json(
        {
          code: "USER_TOKEN_QUOTA_EXCEEDED",
          balance: { usedTokens: 100, limitTokens: 100 },
          message: "private diagnosis",
        },
        { status: 429 },
      ),
    );
    for (let n = 0; n < 5; n++) {
      send.mockResolvedValueOnce(Response.json({ error: { message: "private diagnosis" } }, { status: 429 }));
    }
    const f = await fixture(platformModelCall(send), { waitForModelRetry: async () => {} });
    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    const snapshot = await done(f.runtime, f.sessionSnapshot.id);
    expect(send).toHaveBeenCalledTimes(6);
    expect(snapshot).toMatchObject({ status: "idle", error: null });
    expect(snapshot.messages.at(-1)?.metadata).toMatchObject({
      notice: { level: "warning", code: "USER_TOKEN_QUOTA_EXHAUSTED", message: expect.stringContaining("本月") },
    });
    expect(JSON.stringify(snapshot.messages)).not.toMatch(/private diagnosis|重试上限/);
  });

  it.each(["reset", "eof"])("reports %s after HTTP 200 and partial SDK text without replay", async (end) => {
    const events: LocalEvent[] = [];
    const body = new TransformStream<Uint8Array>();
    const writer = body.writable.getWriter();
    const send = vi.fn(async () => new Response(body.readable, { headers: { "content-type": "text/event-stream" } }));
    const f = await fixture(platformModelCall(send), {
      emit: (event) => events.push(event),
      waitForModelRetry: async () => {},
    });

    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    for (const frame of [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1", role: "assistant", content: [] },
      },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "partial" },
    ])
      await writer.write(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"));
    await expect
      .poll(() => events.some((event) => event.type === "stream" && event.chunk?.type === "text-delta"))
      .toBe(true);
    if (end === "eof") await writer.close();
    else {
      const failure = modelTransportFailure("connection_reset");
      await writer.abort(Object.assign(new Error(failure.message), failure));
    }
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("error");
    expect(completed.error).toContain(end === "eof" ? "响应流提前中断" : "模型连接被重置");
    expect(completed.error).toContain("未自动重试");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream",
        chunk: { type: "error", errorText: completed.error },
      }),
    );
    expect(completed.messages.at(-1)?.metadata).toMatchObject({
      notice: { level: "error", code: "model_connection_failed", message: completed.error },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(completed.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(events.filter((event) => event.type === "stream" && event.chunk?.type === "data-model-retry")).toHaveLength(
      0,
    );
  });

  it("stops after five retries and accepts an explicit next turn without replay", async () => {
    let calls = 0;
    const events: LocalEvent[] = [];
    const f = await fixture(
      async () => {
        calls++;
        if (calls > 6) return reply(text());
        return new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({
              type: "error",
              error: {
                code: "model_connection_failed",
                message: "模型连接被重置",
                retryable: true,
                reason: "connection_reset",
              },
            });
            controller.close();
          },
        });
      },
      { emit: (event) => events.push(event), waitForModelRetry: async () => {} },
    );

    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    const failed = await done(f.runtime, f.sessionSnapshot.id);
    expect(failed.status).toBe("error");
    expect(failed.error).toContain("模型连接被重置");
    expect(failed.error).toContain("已达到自动重试上限（5 次）");
    const notice = { level: "error", code: "model_retry_exhausted", message: failed.error };
    expect(failed.messages.at(-1)?.metadata).toMatchObject({ notice });
    expect(
      events.flatMap((event) =>
        event.type === "stream" && event.chunk?.type === "error" ? [event.chunk.errorText] : [],
      ),
    ).toEqual([failed.error]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream",
        chunk: expect.objectContaining({ type: "finish", messageMetadata: expect.objectContaining({ notice }) }),
      }),
    );
    expect(calls).toBe(6);
    expect(
      events.flatMap((event) => {
        if (event.type !== "stream" || event.chunk?.type !== "data-model-retry") return [];
        return [(event.chunk.data as { state: string }).state];
      }),
    ).toEqual(["retrying", "retrying", "retrying", "retrying", "retrying", "failed"]);

    await f.runtime.send(f.sessionSnapshot.id, user("continue"), randomUUID());
    const recovered = await done(f.runtime, f.sessionSnapshot.id);
    expect(recovered.status).toBe("idle");
    expect(calls).toBe(7);
    expect(recovered.messages.filter((message) => message.role === "user")).toHaveLength(2);
    expect(recovered.messages.find((message) => message.id === failed.turnId)?.metadata).toMatchObject({ notice });
  });

  it("does not retry an explicit terminal provider error after model output has started", async () => {
    let calls = 0;
    const f = await fixture(async () => {
      calls++;
      return new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "partial" });
          controller.enqueue({ type: "text-delta", id: "partial", delta: "partial" });
          controller.enqueue({
            type: "error",
            error: {
              code: "model_stream_interrupted",
              message: "模型响应协议错误，请重新发送消息",
              retryable: false,
              reason: "protocol",
            },
          });
          controller.close();
        },
      });
    });

    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    const failed = await done(f.runtime, f.sessionSnapshot.id);
    expect(failed.status).toBe("error");
    expect(failed.error).toContain("模型响应协议错误");
    expect(calls).toBe(1);
  });

  it("fits the actual SDK prompt and tool declarations before sending long local history to the model", async () => {
    const ceiling = 131_072;
    const window = 307_200;
    let calls = 0;
    const f = await fixture(
      async (request) => {
        calls++;
        const { prompt, tools, toolChoice, responseFormat, reasoning, temperature, topP, maxOutputTokens } =
          request.options;
        const options = {
          tools,
          toolChoice,
          responseFormat,
          reasoning,
          temperature,
          topP,
          maxOutputTokens: maxOutputTokens!,
        };
        const input = estimateModelContextTokens(prompt) + estimateTextTokens(JSON.stringify(options));
        expect(input + ceiling).toBeGreaterThan(window);
        expect(input + options.maxOutputTokens).toBeLessThanOrEqual(window);
        expect(options.maxOutputTokens).toBeGreaterThan(0);
        return reply(text());
      },
      {
        config: async (providerId, reasoningEffort) => ({
          providerId,
          binding: "a".repeat(64),
          supportsImageInput: true,
          reasoningEffort,
          model: "test",
          contextWindow: window,
          maxOutputTokens: ceiling,
        }),
      },
    );
    await f.runtime.send(f.sessionSnapshot.id, user("资".repeat(180_000)), randomUUID());
    const result = await done(f.runtime, f.sessionSnapshot.id);
    expect(result.status, result.error ?? undefined).toBe("idle");
    expect(calls).toBe(1);
  });

  it.each(["recover", "repeated overflow", "after reasoning"] as const)(
    "handles typed overflow following a tool result: %s",
    async (scenario) => {
      let samples = 0;
      let summaries = 0;
      const f = await fixture(async (request) => {
        const prompt = JSON.stringify(request.options.prompt);
        if (prompt.includes("Compress the older transcript prefix")) {
          summaries++;
          return reply(text());
        }
        samples++;
        if (samples === 1)
          return reply([
            {
              type: "tool-call",
              toolName: "read_file",
              toolCallId: "read-once",
              input: JSON.stringify({ path: "notes.txt" }),
            },
          ]);
        if (samples === 2 || scenario === "repeated overflow")
          return reply([
            ...(scenario === "after reasoning"
              ? [
                  { type: "reasoning-start" as const, id: "r" },
                  { type: "reasoning-delta" as const, id: "r", delta: "partial" },
                ]
              : []),
            {
              type: "error",
              error: {
                code: "context_length_exceeded",
                reason: "context",
                retryable: false,
                message: "模型上下文超出窗口",
              },
            },
          ]);
        expect(prompt).toContain("compacted_history");
        return reply(text());
      });
      await writeFile(join(f.sessionSnapshot.workspace, "notes.txt"), "notes ".repeat(1000));
      await f.runtime.send(f.sessionSnapshot.id, user("read notes"), randomUUID());
      const result = await done(f.runtime, f.sessionSnapshot.id);
      expect(result.status, result.error ?? undefined).toBe(scenario === "recover" ? "idle" : "error");
      if (scenario !== "recover") expect(result.error).toContain("模型上下文超出窗口");
      expect(samples).toBe(scenario === "after reasoning" ? 2 : 3);
      expect(summaries).toBe(scenario === "after reasoning" ? 0 : 1);
      const view = f.runtime.journal.loadProjection(f.sessionSnapshot.id).view;
      expect(Object.values(view.calls)).toHaveLength(1);
      expect(Object.values(view.turns)).toHaveLength(1);
    },
  );

  it("retries compaction before reopening a completed tool step while the next sample is still running", async () => {
    let resume: () => void = () => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let samples = 0;
    let compactionCalls = 0;
    const compactionEfforts: string[] = [];
    const events: LocalEvent[] = [];
    const f = await fixture(
      async (request) => {
        if (JSON.stringify(request.options.prompt).includes("Compress the older transcript prefix")) {
          compactionCalls++;
          compactionEfforts.push(request.reasoningEffort);
          if (compactionCalls === 1) {
            return new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                controller.enqueue({
                  type: "error",
                  error: {
                    code: "model_connection_failed",
                    message: "模型连接被重置",
                    retryable: true,
                    reason: "connection_reset",
                  },
                });
                controller.close();
              },
            });
          }
          return reply([
            { type: "text-start", id: "s" },
            { type: "text-delta", id: "s", delta: "saved evidence" },
            { type: "text-end", id: "s" },
          ]);
        }
        if (++samples === 1)
          return reply([
            {
              type: "tool-call",
              toolName: "read_file",
              toolCallId: "durable-read",
              input: JSON.stringify({ path: "evidence.txt" }),
            },
          ]);
        await resumed;
        return reply(text());
      },
      {
        config: async () => ({
          providerId: "provider",
          binding: "a".repeat(64),
          supportsImageInput: true,
          reasoningEffort: "medium",
          model: "test",
          contextWindow: 48_000,
          maxOutputTokens: 1_000,
          autoCompactTokenLimit: 2_000,
        }),
        emit: (event) => events.push(event),
        waitForModelRetry: async () => {},
      },
    );
    await writeFile(join(f.sessionSnapshot.workspace, "evidence.txt"), "evidence ".repeat(1500));
    await f.runtime.send(f.sessionSnapshot.id, user("read evidence"), randomUUID());
    await expect
      .poll(() => JSON.stringify(f.runtime.store.snapshot(f.sessionSnapshot.id).messages))
      .toContain('"state":"output-available"');
    const compacting = f.runtime.store.snapshot(f.sessionSnapshot.id);
    expect(compacting.status, compacting.error ?? undefined).toBe("running");
    resume();
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(compactionCalls).toBe(2);
    expect(compactionEfforts).toEqual(["medium", "medium"]);
    expect(
      events.flatMap((event) =>
        event.type === "stream" && event.chunk?.type === "data-model-retry" ? [event.chunk.data] : [],
      ),
    ).toEqual([
      { state: "retrying", attempt: 1, maxAttempts: 5, reason: "connection_reset" },
      { state: "recovered", attempt: 1, maxAttempts: 5, reason: "connection_reset" },
    ]);
    expect(
      events.flatMap((event) =>
        event.type === "stream" && event.chunk?.type === "data-context-compaction" ? [event.chunk.data] : [],
      ),
    ).toEqual([
      { state: "started", phase: "step" },
      { state: "completed", phase: "step" },
    ]);
    const usage = events.flatMap((event) =>
      event.type === "stream" && event.chunk?.type === "data-context-usage" ? [event.chunk.data] : [],
    );
    expect(usage.length).toBeGreaterThan(0);
    expect(f.runtime.store.snapshot(f.sessionSnapshot.id).contextUsage).toEqual(usage.at(-1));
    const orderedContextEvents = events.reduce<
      Array<{ type: "usage"; usedTokens: number } | { type: "started" | "completed" }>
    >((ordered, event) => {
      if (event.type !== "stream") return ordered;
      if (event.chunk?.type === "data-context-usage")
        ordered.push({ type: "usage", usedTokens: (event.chunk.data as { usedTokens: number }).usedTokens });
      if (event.chunk?.type === "data-context-compaction")
        ordered.push({ type: (event.chunk.data as { state: "started" | "completed" }).state });
      return ordered;
    }, []);
    const compactionStarted = orderedContextEvents.findIndex((event) => event.type === "started");
    const usageBeforeCompaction = orderedContextEvents.findLastIndex(
      (event, index) => index < compactionStarted && event.type === "usage" && event.usedTokens >= 2_000,
    );
    expect(usageBeforeCompaction).toBeGreaterThanOrEqual(0);
    const projection = f.runtime.journal.loadProjection(f.sessionSnapshot.id).view;
    const contextRuns = Object.values(projection.modelRuns).filter((run) => "changeId" in run.owner);
    expect(contextRuns).toHaveLength(1);
    expect(contextRuns[0]).toMatchObject({ status: "settled", outcome: "completed" });
    expect(Object.values(projection.contextChanges)).toEqual([
      expect.objectContaining({ status: "settled", outcome: "completed" }),
    ]);
  });

  it("fails closed before transport when the resolved model drifts from the persisted binding", async () => {
    const call = vi.fn<LocalSessionOptions["call"]>(async () => reply(text()));
    const config = vi
      .fn<LocalSessionOptions["config"]>()
      .mockResolvedValueOnce({
        providerId: "provider",
        binding: "a".repeat(64),
        supportsImageInput: true,
        reasoningEffort: "medium",
        model: "test",
        contextWindow: 100_000,
        maxOutputTokens: 4_000,
      })
      .mockResolvedValue({
        providerId: "provider",
        binding: "a".repeat(64),
        supportsImageInput: true,
        reasoningEffort: "medium",
        model: "drifted-model",
        contextWindow: 100_000,
        maxOutputTokens: 4_000,
      });
    const f = await fixture(call, { config });
    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    await done(f.runtime, f.sessionSnapshot.id);
    expect(config).toHaveBeenCalledTimes(1);
    const before = f.runtime.journal.loadProjection(f.sessionSnapshot.id);

    await expect(f.runtime.send(f.sessionSnapshot.id, user("must not reach transport"), randomUUID())).rejects.toThrow(
      "model settings changed before the Local Turn was admitted",
    );

    expect(f.runtime.get(f.sessionSnapshot.id).status).toBe("idle");
    expect(config).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(1);
    expect(f.runtime.journal.settings(f.sessionSnapshot.id)).toMatchObject({ providerId: "provider", model: "test" });
    expect(f.runtime.journal.loadProjection(f.sessionSnapshot.id).position).toEqual(before.position);
  });

  it("switches the actual model, effort and tool policy at the next sample of the same Turn", async () => {
    const requests: ModelCallInput[] = [];
    const events: LocalEvent[] = [];
    let settingsAppliedBeforeSecondRequest = false;
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture(
      async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          markEntered();
          await gate;
          return reply([
            {
              type: "tool-call",
              toolCallId: "first",
              toolName: "read_file",
              input: JSON.stringify({ path: "notes.txt" }),
            },
          ]);
        }
        if (requests.length === 2) {
          settingsAppliedBeforeSecondRequest = events.some(
            (event) =>
              event.type === "stream" &&
              event.chunk?.type === "data-session-settings" &&
              (event.chunk.data as { settingsRevision?: string }).settingsRevision === "3" &&
              (event.chunk.data as { effectiveAt?: string }).effectiveAt === "current-step",
          );
          return reply([
            {
              type: "tool-call",
              toolCallId: "second",
              toolName: "write_file",
              input: JSON.stringify({ path: "blocked.txt", content: "blocked" }),
            },
          ]);
        }
        return reply(text());
      },
      { emit: (event) => events.push(event) },
    );
    const { id, workspace } = f.sessionSnapshot;
    await writeFile(join(workspace, "notes.txt"), "original");
    await f.runtime.send(id, user("inspect"), randomUUID());
    await entered;
    const turnId = f.runtime.get(id).turnId;
    try {
      await f.runtime.setModelBinding(id, "provider-2", "high");
      await f.runtime.setAuthorizationMode(id, "full-access");
      expect(requests).toHaveLength(1);
      expect(
        events.flatMap((event) =>
          event.type === "stream" &&
          event.chunk?.type === "data-session-settings" &&
          (event.chunk.data as { effectiveAt?: string }).effectiveAt === "next-step"
            ? [event.chunk.data]
            : [],
        ),
      ).toEqual([
        {
          providerId: "provider-2",
          reasoningEffort: "high",
          authorizationMode: "ask-for-approval",
          settingsRevision: "2",
          effectiveAt: "next-step",
        },
        {
          providerId: "provider-2",
          reasoningEffort: "high",
          authorizationMode: "full-access",
          settingsRevision: "3",
          effectiveAt: "next-step",
        },
      ]);
    } finally {
      release();
    }
    const completed = await done(f.runtime, id);
    expect(completed).toMatchObject({ turnId, status: "idle" });
    expect(
      requests.slice(0, 2).map(({ providerId, model, reasoningEffort }) => [providerId, model, reasoningEffort]),
    ).toEqual([
      ["provider", "test", "medium"],
      ["provider-2", "provider-2", "high"],
    ]);
    const attempts = Object.values((await f.runtime.journal.load(id)).view.attempts);
    const first = attempts.find((attempt) => attempt.callId === "first");
    const second = attempts.find((attempt) => attempt.callId === "second");
    expect(first?.plan.authorizationMode).toBe("ask-for-approval");
    expect(second?.plan.authorizationMode).toBe("full-access");
    expect(first?.policyRevision).not.toBe(second?.policyRevision);
    expect(settingsAppliedBeforeSecondRequest).toBe(true);
    expect(
      events.flatMap((event) =>
        event.type === "stream" && event.chunk?.type === "data-session-settings" ? [event.chunk.data] : [],
      ),
    ).toContainEqual({
      providerId: "provider-2",
      reasoningEffort: "high",
      authorizationMode: "full-access",
      settingsRevision: "3",
      effectiveAt: "current-step",
    });
    expect(JSON.stringify(requests[1]?.options.prompt)).toContain("original");
    const systems = requests.map(({ options }) =>
      options.prompt
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n"),
    );
    expect(systems[0]).toMatch(/write_file.*apply_patch.*workspace-relative path/);
    expect(systems[0]).not.toContain("upload_artifacts");
    expect(systems[0]).toContain("GUI app");
    expect(systems[1]).toMatch(/never.*require_escalated.*rejected/);
    expect(systems[1]).not.toContain("GUI app");
    expect(systems[1]).toBe(systems[2]);
    expect(systems[1]!.split("<execution_environment>")[0]).toBe(systems[0]!.split("<execution_environment>")[0]);
    expect(await readFile(join(workspace, "blocked.txt"), "utf8")).toBe("blocked");
    const toolResults = JSON.stringify(requests[2]?.options.prompt.filter((message) => message.role === "tool"));
    expect(toolResults).toContain("blocked.txt");
    expect(toolResults).not.toMatch(/denied|read.only|not permitted|not allowed/i);
    expect(f.runtime.journal.settings(id)).toMatchObject({ providerId: "provider-2", model: "provider-2" });
    expect(f.options.config).toHaveBeenCalledTimes(3);
  });

  it("reuses the draft model through the first Turn and refreshes it on the next Turn", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "read",
                toolName: "read_file",
                input: JSON.stringify({ path: "notes.txt" }),
              },
            ]
          : text(),
      );
    });
    await writeFile(join(f.sessionSnapshot.workspace, "notes.txt"), "original");
    await f.runtime.send(f.sessionSnapshot.id, user("inspect"), randomUUID());
    await done(f.runtime, f.sessionSnapshot.id);

    expect(requests).toHaveLength(2);
    expect(f.options.config).toHaveBeenCalledTimes(1);
    await f.runtime.send(f.sessionSnapshot.id, user("continue"), randomUUID());
    await done(f.runtime, f.sessionSnapshot.id);
    expect(requests).toHaveLength(3);
    expect(f.options.config).toHaveBeenCalledTimes(2);
  });

  it("uses the replacement draft binding and never publishes its private configuration", async () => {
    const call = vi.fn<LocalSessionOptions["call"]>(async () => reply(text()));
    const f = await fixture(call);
    const { id } = f.sessionSnapshot;
    await f.runtime.setModelBinding(id, "provider-2", "high");
    expect(JSON.stringify(f.runtime.get(id))).not.toContain("a".repeat(64));
    await f.runtime.send(id, user("inspect"), randomUUID());
    await done(f.runtime, id);
    expect(call.mock.calls[0]?.[0]).toMatchObject({
      providerId: "provider-2",
      model: "provider-2",
      reasoningEffort: "high",
    });
    expect(f.options.config).toHaveBeenCalledTimes(2);
  });

  it("runs an ordinary Lark subcommand through Bash after discovering the plugin", async () => {
    const requests: ModelCallInput[] = [];
    const {
      runtime,
      sessionSnapshot: { id },
    } = await fixture(async (request) => {
      requests.push(request);
      if (requests.length === 1) return pluginRequest("doubaowork-i18n@builtin");
      if (requests.length === 2)
        return reply([
          {
            type: "tool-call",
            toolCallId: "lark",
            toolName: "bash",
            input: JSON.stringify({ command: "command -v lark-cli && lark-cli calendar --help" }),
          },
        ]);
      return reply(text());
    });
    await runtime.send(id, user("查看飞书日历 CLI 的帮助"), randomUUID());
    if ((await done(runtime, id)).status === "waiting") await submitApproval(runtime, id, true);
    expect((await done(runtime, id)).status).toBe("idle");
    expect(JSON.stringify(requests[1]!.options.prompt)).toContain("lark-cli --help");
    const { view } = await runtime.journal.load(id);
    expect(view.calls.lark).toMatchObject({
      capability: { name: "bash" },
      outcome: "completed",
      output: { data: { exit_code: 0 } },
    });
    expect(JSON.stringify(view.calls.lark!.output)).toContain("/bin/lark-cli@");
    expect(JSON.stringify(view.calls.lark!.output)).toContain("lark-cli calendar");
  });

  it("loads the inspection plugin and its skill independently of browser actions", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      if (requests.length === 1) return pluginRequest("doubaowork-i18n@builtin");
      if (requests.length === 2) return reply([inspectionSkillCall()]);
      if (requests.length === 3) return pluginRequest("browser@builtin");
      if (requests.length === 4)
        return reply([
          {
            type: "tool-call",
            toolCallId: "lookup",
            toolName: "workflow",
            input: JSON.stringify({ js: 'return (await tools.tool_search({query:"browser__inspect_view"})).tools' }),
          },
        ]);
      return reply(text());
    });
    await f.runtime.send(f.sessionSnapshot.id, user("检查豆包工作的国际化问题"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    const tools = requests.map((request) => request.options.tools?.map((t) => t.name));
    expect(tools[0]).toContain("load_plugin");
    expect(tools[0]).not.toContain("load_skill");
    expect(JSON.stringify(requests[0]!.options.prompt)).not.toContain("browser__");
    expect(JSON.stringify(requests[1]!.options.prompt)).toContain("doubaowork-i18n@builtin:i18n-inspect");
    expect(tools[1]).toContain("load_skill");
    expect(tools[2]).toContain("workflow");
    expect(JSON.stringify(requests[2]!.options.prompt)).toContain("loaded_skill");
    expect(JSON.stringify(requests[4]!.options.prompt)).toContain("browser__wait_for_selector");
    const programs = requests.map((request) => request.options.tools?.find((t) => t.name === "workflow"));
    const initial = programs[0];
    const active = programs[3];
    if (initial?.type !== "function" || active?.type !== "function") throw new Error("Missing workflow declaration");
    expect(programs[2]).toEqual(initial);
    expect(initial.description).not.toContain("browser__");
    expect(active.description).toContain("tools.browser__locate");
    expect(active.description).toContain("tools.browser__inspect_view");
    expect({ ...active, description: initial.description }).toEqual(initial);
    expect(programs[4]).toEqual(active);
    expect(tools[3]).not.toContain("browser__click");
    expect(tools[3]).not.toContain("desktop__snapshot");
  });

  it("rejects malformed browser input before approval and withdraws a failed browser across reloads until the next turn", async () => {
    const start = vi
      .spyOn(LocalBrowserSandbox.prototype, "start")
      .mockRejectedValue(new BrowserUnavailableError("Connection denied."));
    onTestFinished(() => start.mockRestore());
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      const call = (toolName: string, input: object) =>
        reply([{ type: "tool-call", toolName, toolCallId: "test-" + requests.length, input: JSON.stringify(input) }]);
      switch (requests.length) {
        case 1:
        case 5:
        case 8:
        case 10:
          return call("load_plugin", { id: "browser@builtin" });
        case 2:
          return pluginRequest("browser@builtin", "browser__find");
        case 3:
          return call("browser__find", { locator: "role", name: "Save", action: "click" });
        case 6:
        case 11:
          return call("tool_search", { query: "browser__open" });
        case 7:
          return call("browser__open", { url: "https://example.test/" });
        default:
          return reply(text());
      }
    });
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("inspect the page"), randomUUID());
    expect((await done(f.runtime, id)).status).toBe("idle");
    const { view } = await f.runtime.journal.load(id);
    expect(view.calls["test-3"]?.inputError?.code).toBe("INVALID_TOOL_INPUT");
    expect(start).not.toHaveBeenCalled();
    await f.runtime.setAuthorizationMode(id, "full-access");
    await f.runtime.send(id, user("open the page"), randomUUID());
    expect((await done(f.runtime, id)).status).toBe("idle");
    const tools = (step: number) => requests[step - 1]!.options.tools!.map((item) => item.name);
    expect(tools(7)).toContain("browser__open");
    expect(tools(8)).not.toContain("browser__open");
    expect(tools(9)).not.toContain("browser__open");
    expect(tools(9)).toContain("workflow");
    expect(JSON.stringify(requests[8]!.options.prompt)).toContain(
      "browser@builtin unavailable for the rest of this turn",
    );
    expect((await f.runtime.journal.load(id)).view.calls["test-8"]?.outcome).toBe("failed");
    expect(start).toHaveBeenCalledOnce();
    await f.runtime.send(id, user("try again"), randomUUID());
    expect((await done(f.runtime, id)).status).toBe("idle");
    expect(tools(12)).toContain("browser__open");
    expect(JSON.stringify(requests[11]!.options.prompt)).not.toContain(
      "browser@builtin unavailable for the rest of this turn",
    );
  });

  it.each(["browser__upload", "browser__click", "browser__eval", "desktop__mouse_click"])(
    "discovers %s without starting a process",
    async (name) => {
      const requests: ModelCallInput[] = [];
      const f = await fixture(async (request) => {
        requests.push(request);
        if (requests.length === 1) return pluginRequest(name.split("__")[0] + "@builtin");
        const query = requests.length === 2 ? name : undefined;
        return reply(
          query
            ? [
                {
                  type: "tool-call",
                  toolCallId: query,
                  toolName: "tool_search",
                  input: JSON.stringify({ query }),
                },
              ]
            : text(),
        );
      });
      await f.runtime.send(f.sessionSnapshot.id, user("find browser tools"), randomUUID());
      expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
      const initial = requests[0]!.options.tools!.map((t) => t.name);
      expect(initial).not.toContain("browser__open");
      expect(initial).not.toContain(name);
      const selected = requests[1]!.options.tools!.map((t) => t.name);
      expect(selected).not.toContain(name);
      expect(requests[2]!.options.tools!.map((t) => t.name)).toEqual([...selected, name]);
    },
  );

  it.each([
    {
      name: "workflow",
      input: { js: 'await tools.desktop__sequence({app:"Calculator",windowId:"10",buttons:["7"]})' },
    },
    { name: "workflow", input: { js: 'await tools.browser__click({selector:"@e1"})' } },
    { name: "browser__open", input: { url: "https://example.test/" } },
    { name: "browser__open_isolated", input: { url: "https://example.test/" } },
    { name: "desktop__sequence", input: { app: "Calculator", windowId: "10", buttons: ["7", "×", "6", "="] } },
    { name: "desktop__launch", input: { app: "Calculator" } },
    { name: "desktop__snapshot", input: { app: "TextEdit" } },
    { name: "desktop__screenshot", input: { app: "Calculator" } },
  ])("requires approval for $name and resumes after a refusal without executing", async ({ name, input }) => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      const plugin =
        (input.js ? (input.js.includes("desktop__") ? "desktop" : "browser") : name.split("__")[0]) + "@builtin";
      if (requests.length === 1) return pluginRequest(plugin);
      if (requests.length === 2) return pluginRequest(plugin, name);
      return reply(
        requests.length === 3
          ? [
              {
                type: "tool-call",
                toolCallId: "open",
                toolName: name,
                input: JSON.stringify(input),
              },
            ]
          : text(),
      );
    });
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("inspect this page"), randomUUID());
    const pending = await done(f.runtime, id);
    expect(pending.status).toBe("waiting");
    expect(pendingApproval(pending)).toBeTruthy();
    if (name === "workflow") {
      const { view } = await f.runtime.journal.load(id);
      const child = view.calls["open:tool-1"];
      expect(child?.owner).toEqual({ callId: "open" });
      expect(child?.capability.name).toBe(input.js?.includes("desktop__") ? "desktop__sequence" : "browser__click");
      expect(interactionFor(pending, (item) => item.status === "open").toolCallId).toBe(child?.callId);
      const cursor = await f.runtime.journal.loadProgramCursor(id, "open");
      expect(cursor).toBeDefined();
      expect(JSON.stringify([pending.messages, view])).not.toContain(cursor!.continuation);
      expect(JSON.stringify([pending.messages, view])).not.toContain(cursor!.signingKey);
    }
    if (input.js?.includes("desktop__sequence") || name === "desktop__sequence") {
      const binding = interactionFor(pending, (item) => item.status === "open");
      expect(binding.approvalOptions?.sessionOptionId).toBeUndefined();
    }
    await submitApproval(f.runtime, id, false);
    const finished = await done(f.runtime, id);
    expect(finished.status).toBe("idle");
    expect(await f.runtime.journal.loadProgramCursor(id, "open")).toBeUndefined();
    expect(
      finished.messages
        .flatMap((message) => message.parts)
        .some((part) => isToolUIPart(part) && part.state === "output-denied"),
    ).toBe(true);
  });

  it("steers between workflow batches, publishes one task receipt and never repeats the completed batch", async () => {
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const trace: string[] = [];
    const prompts: string[] = [];
    const f = await fixture(
      async (request) => {
        prompts.push(JSON.stringify(request.options.prompt));
        trace.push("model-" + prompts.length);
        if (prompts.length === 1)
          return reply([
            {
              type: "tool-call",
              toolName: "workflow",
              toolCallId: "program",
              input: JSON.stringify({
                js: 'await tools.web_search({query:"first"}); await tools.web_search({query:"second"}); return "both-finished"',
              }),
            },
          ]);
        return reply(text());
      },
      {
        webSearch: async ({ query }) => {
          trace.push(query);
          if (query === "first") {
            first.resolve();
            await release.promise;
          }
          return { query, untrusted: true, results: [] };
        },
      },
    );
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("search twice"), randomUUID());
    await first.promise;
    try {
      await f.runtime.submitRunInput(
        id,
        f.runtime.get(id).turnId!,
        user("answer this first"),
        randomUUID(),
        "follow-up",
      );
    } finally {
      release.resolve();
    }
    const result = await done(f.runtime, id);
    expect(result.status).toBe("idle");
    expect(trace).toEqual(["model-1", "first", "model-2", "second", "model-3"]);
    expect(prompts[1]).toContain("answer this first");
    expect(prompts[1]).toContain("taskId");
    expect(prompts[1]).not.toContain("<task_result ");
    expect(prompts[2]?.match(/<task_result /gu)).toHaveLength(1);
    expect(prompts[2]).toContain("both-finished");
    const { view } = f.runtime.journal.loadProjection(id);
    expect(view.calls.program?.outcome).toBe("completed");
    expect(Object.values(view.tasks)).toMatchObject([{ kind: "tool", status: "ended", outcome: "completed" }]);
    expect(await f.runtime.journal.loadProgramCursor(id, "program")).toBeUndefined();
  });

  it("owns the active program batch across approval and releases its cursor before the next sibling", async () => {
    const reads: string[] = [];
    let step = 0;
    const f = await fixture(
      async () => {
        switch (++step) {
          case 1:
            return pluginRequest("browser@builtin");
          case 2:
            return pluginRequest("desktop@builtin");
          case 3:
            return reply([
              {
                type: "tool-call",
                toolName: "workflow",
                toolCallId: "a",
                input: JSON.stringify({
                  js: 'const pair=await Promise.all([tools.web_search({query:"first"}),tools.web_search({query:"second"})]); await tools.desktop__sequence({app:"Calculator",windowId:"10",buttons:["7"]}); return pair',
                }),
              },
              {
                type: "tool-call",
                toolName: "workflow",
                toolCallId: "b",
                input: JSON.stringify({ js: 'await tools.browser__click({selector:"#confirm"})' }),
              },
            ]);
          default:
            return reply(text());
        }
      },
      {
        webSearch: async ({ query }) => {
          reads.push(query);
          return { query, untrusted: true, results: [] };
        },
      },
    );
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("inspect a page"), randomUUID());
    const first = await done(f.runtime, id);
    expect(first.status).toBe("waiting");
    expect(reads.sort()).toEqual(["first", "second"]);
    expect(first.interactionBindings.filter((i) => i.status === "open").map((i) => i.toolCallId)).toEqual(["a:tool-3"]);
    const cursor = await f.runtime.journal.loadProgramCursor(id, "a");
    expect(cursor).toBeDefined();
    expect(await f.runtime.journal.loadProgramCursor(id, "b")).toBeUndefined();
    expect(JSON.stringify(first.messages)).not.toContain(cursor!.continuation);
    await submitApproval(f.runtime, id, false);
    const second = await done(f.runtime, id);
    expect(second.status).toBe("waiting");
    expect(await f.runtime.journal.loadProgramCursor(id, "a")).toBeUndefined();
    const binding = interactionFor(second, (i) => i.status === "open");
    expect(binding.toolCallId).toBe("b:tool-1");
    await submitApproval(f.runtime, id, false, binding);
    expect((await done(f.runtime, id)).status).toBe("idle");
    expect(await f.runtime.journal.loadProgramCursor(id, "b")).toBeUndefined();
    expect(reads).toHaveLength(2);
  });

  it("freezes plugin tools for the Turn, persists only the audit snapshot and disposes resources", async () => {
    const requests: ModelCallInput[] = [];
    const dispose = vi.fn(async () => {});
    const snapshot = docsSnapshot();
    const f = await fixture(
      async (request) => {
        requests.push(request);
        if (requests.length === 1) return pluginRequest("docs@external");
        return reply(
          requests.length === 2
            ? [
                {
                  type: "tool-call",
                  toolCallId: "discover-docs",
                  toolName: "tool_search",
                  input: JSON.stringify({ query: "document search" }),
                },
              ]
            : text(),
        );
      },
      {
        resolvePlugins: async () => snapshot,
        pluginLoader: {
          async load(snapshot, context) {
            const loaded = await new PluginManager().load(snapshot, context);
            return {
              ...loaded,
              async dispose() {
                await loaded.dispose();
                await dispose();
              },
            };
          },
        },
      },
    );

    await f.runtime.send(f.sessionSnapshot.id, user("search"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(requests).toHaveLength(3);
    expect(requests[0].options.tools?.map((candidate) => candidate.name)).not.toContain("mcp__docs__search");
    expect(requests[2].options.tools?.map((candidate) => candidate.name)).toContain("mcp__docs__search");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("does not invent workspace changes for a capability question", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(text());
    });
    await f.runtime.send(f.sessionSnapshot.id, user("你能帮我干啥？"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(requests).toHaveLength(1);
    const initialTools = requests[0].options.tools?.map((candidate) => candidate.name) ?? [];
    expect(initialTools).toEqual(expect.arrayContaining(["bash", "read_file", "apply_patch", "write_file"]));
    expect(initialTools).toContain("tool_search");
    expect(initialTools).toContain("ask_user");
    expect(initialTools).toEqual(expect.arrayContaining(["spawn_agent", "wait_agent", "list_agents"]));
    expect(initialTools).toContain("workflow");
    expect(initialTools).not.toContain("generate_images");
    expect(initialTools).not.toContain("generate_video");
    const toolSearch = requests[0].options.tools?.find((candidate) => candidate.name === "tool_search");
    const toolSearchDescription = toolSearch && "description" in toolSearch ? toolSearch.description : undefined;
    expect(toolSearchDescription).toContain("generate_images");
    expect(toolSearchDescription).toContain("generate_video");
    expect(JSON.stringify(requests[0].options.prompt)).not.toContain("工作区内容已变化");
  });

  it.each(["root", "child"])("shares execution capacity across parallel %s spawn calls", async (level) => {
    const release = gate();
    const rootDispatched = gate();
    const observed = gate();
    const prompts: string[] = [];
    const spawn = (names: string[]) =>
      reply(
        names.map((name) => ({
          type: "tool-call" as const,
          toolCallId: "delegate-" + name,
          toolName: "spawn_agent",
          input: JSON.stringify({ task_name: name, message: "assignment-" + name, fork_turns: "none" }),
        })),
      );
    let rootSteps = 0,
      childSteps = 0;
    const f = await fixture(async (request) => {
      const prompt = JSON.stringify(request.options.prompt);
      if (prompt.includes("root capacity test")) {
        if (++rootSteps === 1) return spawn(level === "root" ? ["one", "two", "three", "four"] : ["leader", "sibling"]);
        rootDispatched.resolve();
        if (level === "root") {
          prompts.push(prompt);
          observed.resolve();
        }
      } else if (prompt.includes("assignment-leader")) {
        await rootDispatched.promise;
        if (++childSteps === 1) return spawn(["three", "four"]);
        prompts.push(prompt);
        observed.resolve();
      }
      await release.promise;
      return reply(text());
    });
    const id = f.sessionSnapshot.id;
    await f.runtime.send(id, user("root capacity test"), randomUUID());
    try {
      await observed.promise;
      const root = f.runtime.journal.loadProjection(id).view;
      const leader = Object.values(root.childSessions).find((child) => child.name === "leader");
      const owner = level === "root" ? root : f.runtime.journal.loadProjection(leader!.sessionId).view;
      expect(Object.keys(owner.childSessions)).toHaveLength(level === "root" ? 3 : 1);
      expect(Object.keys(owner.tasks)).toHaveLength(level === "root" ? 3 : 1);
      expect(prompts[0]).toContain("agent thread limit reached");
      expect(prompts[0]).not.toContain("Do not spawn sub-agents unless");
      expect(prompts[0].includes("Proactively use spawn_agent")).toBe(level === "root");
    } finally {
      release.resolve();
      await done(f.runtime, id);
    }
  });

  it.each(["none", "all"])(
    "ends a refused startup without replaying fork_turns=%s or admitting a follow-up",
    async (forkTurns) => {
      let drifted = false;
      let spawned = false;
      let resumed = false;
      const childPrompts: string[] = [];
      const f = await fixture(
        async (request) => {
          const prompt = JSON.stringify(request.options.prompt);
          if (!spawned) {
            spawned = true;
            drifted = true;
            return reply([
              {
                type: "tool-call",
                toolCallId: "delegate",
                toolName: "spawn_agent",
                input: JSON.stringify({ task_name: "worker", message: "first assignment", fork_turns: forkTurns }),
              },
            ]);
          }
          if (prompt.includes("You are a child agent")) childPrompts.push(prompt);
          if (!resumed && prompt.includes("model settings changed before the Local Turn was admitted")) {
            resumed = true;
            drifted = false;
            return reply([
              {
                type: "tool-call",
                toolCallId: "resume",
                toolName: "followup_task",
                input: JSON.stringify({ target: "worker", message: "second assignment" }),
              },
            ]);
          }
          return reply(text());
        },
        {
          config: async (providerId, reasoningEffort) => ({
            providerId,
            binding: "a".repeat(64),
            supportsImageInput: true,
            reasoningEffort,
            model: drifted ? "changed" : "test",
            contextWindow: 100_000,
            maxOutputTokens: 4000,
          }),
        },
      );
      const id = f.sessionSnapshot.id;
      await f.runtime.send(id, user("startup failure"), randomUUID());
      const root = () => f.runtime.journal.loadProjection(id).view;
      await expect.poll(() => Object.values(root().tasks)[0]?.status).toBe("ended");
      const completed = await done(f.runtime, id);
      const view = root();
      const children = Object.values(view.childSessions);
      expect(children).toHaveLength(1);
      expect(Object.values(view.deliveries).filter((row) => row.source && "taskId" in row.source)).toHaveLength(1);
      expect(Object.values(view.tasks)[0]).toMatchObject({ status: "ended", outcome: "failed" });
      expect(resumed).toBe(true);
      expect(JSON.stringify(completed.messages)).toContain("already ended");
      const child = f.runtime.journal.loadProjection(children[0].sessionId).view;
      expect(child.session.status).toBe("ended");
      expect(Object.values(child.deliveries).map((row) => row.outcome)).toEqual(["failed"]);
      expect(Object.keys(child.turns)).toHaveLength(0);
      expect(childPrompts).toHaveLength(0);
      const stream = f.runtime.openDelegatedTaskStream(id, Object.values(view.tasks)[0].taskId);
      expect(stream.frame.status).toBe("failed");
      expect(JSON.stringify(stream.frame.messages)).not.toContain("startup failure");
      expect(JSON.stringify(stream.frame.messages)).not.toContain("second assignment");
      f.runtime.closeDelegatedTaskStream(stream.subscriptionId);
      expect(f.options.reportTaskError).not.toHaveBeenCalled();
    },
  );

  it.each(["schedule", "subscribe"] as const)("keeps the root stream live on child %s failure", async (operation) => {
    const events: LocalEvent[] = [];
    const childRan = gate();
    const finishRoot = gate();
    let parentSamples = 0;
    let childSamples = 0;
    const f = await fixture(
      async (request) => {
        if (!JSON.stringify(request.options.prompt).includes("root request")) {
          childSamples++;
          childRan.resolve();
          return reply(text());
        }
        if (++parentSamples === 1) {
          if (operation === "schedule")
            vi.mocked(f.options.config).mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
          return reply([
            {
              type: "tool-call",
              toolCallId: "delegate",
              toolName: "spawn_agent",
              input: JSON.stringify({ task_name: "worker", fork_turns: "none", message: "do the check" }),
            },
          ]);
        }
        await finishRoot.promise;
        return reply(text());
      },
      { emit: (event) => events.push(event) },
    );
    const id = f.sessionSnapshot.id;
    await f.runtime.send(id, user("root request"), randomUUID());
    await childRan.promise;
    const taskId = Object.keys(f.runtime.journal.loadProjection(id).view.tasks)[0]!;
    try {
      if (operation === "subscribe") {
        vi.spyOn(f.runtime.journal, "subscribe").mockImplementationOnce(() => {
          throw new Error("child subscription failed");
        });
        const { subscriptionId } = f.runtime.openDelegatedTaskStream(id, taskId);
        expect(events.filter((event) => event.type === "delegated-task-stream")).toEqual([
          { type: "delegated-task-stream", subscriptionId, frame: null },
        ]);
      }
    } finally {
      finishRoot.resolve();
    }
    expect((await done(f.runtime, id)).status).toBe("idle");
    expect(childSamples).toBe(1);
    const { view } = f.runtime.journal.loadProjection(id);
    expect(Object.keys(view.childSessions)).toHaveLength(1);
    const child = Object.values(view.childSessions)[0]!.sessionId;
    await done(f.runtime, child);
    expect(Object.keys(f.runtime.journal.loadProjection(child).view.turns)).toHaveLength(1);
    expect(f.options.reportTaskError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      parentSessionId: id,
      taskId,
      operation,
    });
    expect(events.filter((event) => event.type === "runtime-error")).toEqual([]);
    const stream = events.filter((event) => event.type === "stream" && event.sessionId === id);
    expect(stream).toContainEqual(
      expect.objectContaining({ chunk: expect.objectContaining({ type: "text-delta", delta: "已完成" }) }),
    );
    expect(stream.at(-1)).toMatchObject({ chunk: null });
  });

  it("resumes the same development agent after a silent completion and receives its explicit report", async () => {
    const events: LocalEvent[] = [];
    const childRequests: ModelCallInput[] = [];
    let spawned = false;
    let followed = false;
    let childStep = 0;
    const f = await fixture(
      async (request) => {
        const prompt = JSON.stringify(request.options.prompt);
        if (prompt.includes("create child-marker.txt") && !prompt.includes("delegate the implementation")) {
          childRequests.push(request);
          childStep += 1;
          if (childStep === 4) {
            return reply([
              {
                type: "tool-call",
                toolCallId: "developer-report",
                toolName: "send_message",
                input: JSON.stringify({ target: "parent", message: "Both marker files are ready." }),
              },
            ]);
          }
          return childStep === 1 || childStep === 3
            ? reply([
                {
                  type: "tool-call",
                  toolCallId: childStep === 1 ? "child-patch" : "child-followup-patch",
                  toolName: "apply_patch",
                  input: JSON.stringify(
                    childStep === 1
                      ? "*** Begin Patch\n*** Add File: child-marker.txt\n+created by child\n*** End Patch"
                      : "*** Begin Patch\n*** Add File: followup-marker.txt\n+created by resumed child\n*** End Patch",
                  ),
                },
              ])
            : reply(text());
        }
        const followup = prompt.includes("ask the existing developer to continue");
        if (followup ? followed : spawned) return reply(text());
        if (followup) followed = true;
        else spawned = true;
        return reply([
          {
            type: "tool-call",
            toolCallId: !followup ? "spawn-developer" : "followup-developer",
            toolName: !followup ? "spawn_agent" : "followup_task",
            input: JSON.stringify({
              ...(!followup ? { task_name: "developer", fork_turns: "none" } : { target: "developer" }),
              message: !followup
                ? "create child-marker.txt with the requested content"
                : "create followup-marker.txt from the follow-up",
            }),
          },
        ]);
      },
      { emit: (event) => events.push(event) },
    );

    await f.runtime.setAuthorizationMode(f.sessionSnapshot.id, "full-access");
    await f.runtime.send(f.sessionSnapshot.id, user("delegate the implementation"), randomUUID());
    await expect
      .poll(() => Object.values(f.runtime.journal.loadProjection(f.sessionSnapshot.id).view.childSessions).length, {
        timeout: 8000,
      })
      .toBe(1);
    const parentView = f.runtime.journal.loadProjection(f.sessionSnapshot.id).view;
    const childSessionId = Object.values(parentView.childSessions)[0]?.sessionId;
    expect(childSessionId).toBeDefined();
    if (!childSessionId) throw new Error("missing durable ChildSession");
    const completedChild = await done(f.runtime, childSessionId);
    expect(completedChild.status).toBe("idle");
    expect(completedChild.error).toBeNull();
    expect(childRequests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(completedChild.messages)).toContain('"type":"tool-apply_patch"');
    const childPatch = completedChild.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool-apply_patch");
    expect(childPatch).toMatchObject({ state: "output-available", output: { ok: true, status: "completed" } });
    await expect
      .poll(() => readFile(join(f.sessionSnapshot.workspace, "child-marker.txt"), "utf8").catch(() => ""), {
        timeout: 8000,
      })
      .toBe("created by child\n");

    const childTools = childRequests[0]?.options.tools?.map((candidate) => candidate.name) ?? [];
    expect(childTools).toEqual(
      expect.arrayContaining(["bash", "read_file", "apply_patch", "write_file", "spawn_agent", "wait_agent"]),
    );
    expect(childTools).not.toContain("ask_user");
    expect(f.runtime.store.snapshot(childSessionId).workspace).toBe(f.sessionSnapshot.workspace);
    expect(f.runtime.store.snapshot(childSessionId).authorizationMode).toBe("full-access");

    await expect
      .poll(
        () =>
          f.runtime.journal.loadProjection(f.sessionSnapshot.id).view.tasks[Object.keys(parentView.tasks)[0]!]?.status,
      )
      .toBe("idle");
    await done(f.runtime, f.sessionSnapshot.id);
    const childReports = () =>
      Object.values(f.runtime.journal.loadProjection(f.sessionSnapshot.id).view.deliveries).filter(
        ({ source }) => source && "agentMessage" in source,
      );
    expect(childReports()).toHaveLength(0);
    const publications = () =>
      f.runtime
        .get(f.sessionSnapshot.id)
        .messages.flatMap((message) =>
          message.parts.flatMap((part) =>
            part.type === "data-file" && part.data && typeof part.data === "object" && "workspace_path" in part.data
              ? [part.data.workspace_path]
              : [],
          ),
        );
    expect(publications()).toEqual(["child-marker.txt"]);
    const firstChildTurnId = f.runtime.journal.loadProjection(childSessionId).view.session.latestTurnId;
    await f.runtime.send(f.sessionSnapshot.id, user("ask the existing developer to continue"), randomUUID());
    await expect.poll(() => childRequests.length, { timeout: 8000 }).toBeGreaterThanOrEqual(4);
    await expect
      .poll(() => readFile(join(f.sessionSnapshot.workspace, "followup-marker.txt"), "utf8").catch(() => ""), {
        timeout: 8000,
      })
      .toBe("created by resumed child\n");
    expect(Object.values(f.runtime.journal.loadProjection(f.sessionSnapshot.id).view.childSessions)).toHaveLength(1);
    expect(f.runtime.store.snapshot(childSessionId).id).toBe(childSessionId);
    for (const query of [{}, { workspace: f.sessionSnapshot.workspace }]) {
      expect(f.runtime.store.list(query).items.map((sessionSnapshot) => sessionSnapshot.id)).toEqual([
        f.sessionSnapshot.id,
      ]);
    }
    expect(
      events.some((event) =>
        event.type === "session-updated"
          ? event.sessionSnapshot.id === childSessionId
          : "sessionId" in event && event.sessionId === childSessionId,
      ),
    ).toBe(false);
    const taskId = Object.keys(parentView.tasks)[0]!;
    const stream = f.runtime.openDelegatedTaskStream(f.sessionSnapshot.id, taskId);
    expect(stream.frame.messages.find((message) => message.id === firstChildTurnId)?.metadata).toMatchObject({
      runId: firstChildTurnId,
      providerId: "provider",
      status: "completed",
      startedAt: expect.any(String),
      durationMs: expect.any(Number),
    });
    expect(JSON.stringify(stream.frame.messages)).not.toContain("<agent_assignment");
    expect(stream.frame.messages.flatMap((message) => message.parts.map((part) => part.type))).toContain(
      "tool-apply_patch",
    );
    expect(
      stream.frame.messages
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            part.type === "data-file" &&
            typeof part.data === "object" &&
            part.data !== null &&
            "workspace_path" in part.data &&
            part.data.workspace_path === "child-marker.txt",
        ),
    ).toBeDefined();
    f.runtime.closeDelegatedTaskStream(stream.subscriptionId);
    expect(() => f.runtime.openDelegatedTaskStream(f.sessionSnapshot.id, "unknown")).toThrow();
    await done(f.runtime, f.sessionSnapshot.id);
    expect(f.runtime.journal.loadProjection(childSessionId).view.session.latestTurnId).not.toBe(firstChildTurnId);
    expect(publications()).toEqual(["child-marker.txt", "followup-marker.txt"]);
    expect(childReports()).toMatchObject([
      {
        source: { agentMessage: { sender: "child", callId: "developer-report" } },
        parts: [{ kind: "text", text: "Both marker files are ready." }],
      },
    ]);
    await f.runtime.remove(f.sessionSnapshot.id);
    expect(f.runtime.store.list().items).toHaveLength(0);
    expect(f.runtime.store.has(childSessionId)).toBe(false);
  });

  it("keeps an open parent approval independent and applies the child's command rule to the next parent call", async () => {
    let parentStep = 0;
    let childStep = 0;
    let parentRepeated = false;
    const command = {
      command: `python3 -c 'from pathlib import Path; Path("approved-child.txt").write_bytes(b"approved child\\n")'`,
      sandbox_permissions: "require_escalated",
      justification: "允许写入测试文件吗？",
    };
    const frames: Array<ReturnType<LocalSessionManager["openDelegatedTaskStream"]>["frame"]> = [];
    const f = await fixture(
      async (request) => {
        const prompt = JSON.stringify(request.options.prompt);
        if (prompt.includes("create approved-child.txt") && !prompt.includes("delegate approval work")) {
          childStep += 1;
          return childStep === 1
            ? reply([
                {
                  type: "tool-call",
                  toolCallId: "approved-child-command",
                  toolName: "bash",
                  input: JSON.stringify(command),
                },
              ])
            : childStep === 2
              ? reply([
                  {
                    type: "tool-call",
                    toolCallId: "child-report",
                    toolName: "send_message",
                    input: JSON.stringify({ target: "parent", message: "approved-child.txt created" }),
                  },
                ])
              : reply(text());
        }
        if (prompt.includes("approved-child.txt created") && !parentRepeated) {
          parentRepeated = true;
          return reply([
            {
              type: "tool-call",
              toolCallId: "root-repeated-command",
              toolName: "bash",
              input: JSON.stringify(command),
            },
          ]);
        }
        parentStep += 1;
        if (parentStep === 2) {
          return reply([
            {
              type: "tool-call",
              toolCallId: "already-pending",
              toolName: "bash",
              input: JSON.stringify(command),
            },
          ]);
        }
        return parentStep === 1
          ? reply([
              {
                type: "tool-call",
                toolCallId: "spawn-approved-child",
                toolName: "spawn_agent",
                input: JSON.stringify({
                  task_name: "approval-worker",
                  fork_turns: "none",
                  message: "create approved-child.txt",
                }),
              },
            ])
          : reply(text());
      },
      {
        emit(event) {
          if (event.type === "delegated-task-stream" && event.frame) frames.push(event.frame);
        },
      },
    );

    const rootId = f.sessionSnapshot.id;
    let opened: ReturnType<LocalSessionManager["openDelegatedTaskStream"]> | undefined;
    const create = f.runtime.store.create.bind(f.runtime.store);
    vi.spyOn(f.runtime.store, "create").mockImplementationOnce((child) => {
      const task = Object.values(f.runtime.journal.loadProjection(rootId).view.tasks)[0]!;
      opened = f.runtime.openDelegatedTaskStream(rootId, task.taskId);
      expect(opened.frame).toEqual({
        childSessionId: child.id,
        cursor: 0,
        status: "working",
        messages: [],
        interactionBindings: [],
      });
      create(child);
    });
    await f.runtime.send(rootId, user("delegate approval work"), randomUUID());
    const openBinding = () =>
      frames.flatMap((frame) => frame.interactionBindings).find((binding) => binding.status === "open");
    await expect.poll(openBinding, { timeout: 8000 }).toBeDefined();
    expect(frames.at(-1)?.messages.at(-1)?.metadata).toMatchObject({
      status: "streaming",
      startedAt: expect.any(String),
    });
    const sourceBinding = openBinding()!;
    const childSessionId = opened!.frame.childSessionId;
    expect(sourceBinding).toMatchObject({ sourceSessionId: childSessionId, status: "open" });
    const rootApproval = () =>
      f.runtime
        .get(rootId)
        .interactionBindings.find(
          (candidate) => candidate.toolCallId === "already-pending" && candidate.status === "open",
        );
    await expect.poll(rootApproval, { timeout: 8000 }).toBeDefined();
    const pendingRoot = rootApproval()!;
    expect(pendingRoot.sourceSessionId).toBe(rootId);
    expect(pendingRoot.interactionId).not.toBe(sourceBinding.interactionId);
    const binding = sourceBinding;
    if (!binding) throw new Error("missing source approval binding");
    if (!binding?.approvalOptions) throw new Error("missing delegated approval binding");

    expect(f.runtime.get(rootId).status).toBe("waiting");
    const otherRoot = await f.runtime.create(f.sessionSnapshot.workspace, "provider", "medium", "ask-for-approval");
    await expect(
      f.runtime.submitInteractionResponse(otherRoot.id, {
        ...binding,
        value: { optionId: binding.approvalOptions.acceptOptionId },
      }),
    ).rejects.toThrow("不属于当前 Session tree");
    await f.runtime.submitInteractionResponse(rootId, {
      ...binding,
      value: { optionId: "approve-execpolicy-amendment" },
    });

    expect((await done(f.runtime, childSessionId)).status).toBe("idle");
    expect(rootApproval()).toEqual(pendingRoot);
    await f.runtime.submitInteractionResponse(rootId, {
      ...pendingRoot,
      value: { optionId: pendingRoot.approvalOptions!.declineOptionId },
    });
    await expect
      .poll(() => f.runtime.journal.loadProjection(rootId).view.calls["root-repeated-command"]?.status, {
        timeout: 8000,
      })
      .toBe("settled");
    await done(f.runtime, rootId);
    const settledRoot = f.runtime.journal.loadProjection(rootId).view;
    expect(Object.keys(settledRoot.interactions)).toEqual([pendingRoot.interactionId]);
    expect(settledRoot.calls["already-pending"]?.outcome).toBe("rejected");
    expect(Object.values(settledRoot.attempts).filter(({ callId }) => callId === "already-pending")).toHaveLength(0);
    expect(f.runtime.journal.loadProjection(rootId).view.calls["root-repeated-command"]?.outcome).toBe("completed");
    expect(await readFile(join(f.sessionSnapshot.workspace, "approved-child.txt"), "utf8")).toBe("approved child\n");
    expect(f.runtime.journal.loadProjection(childSessionId).view.interactions[binding.interactionId]?.outcome).toBe(
      "accepted",
    );
    const reports = Object.values(f.runtime.journal.loadProjection(rootId).view.deliveries).filter(
      (delivery) =>
        delivery.source && "agentMessage" in delivery.source && delivery.source.agentMessage.callId === "child-report",
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]?.parts).toEqual([{ kind: "text", text: "approved-child.txt created" }]);
    f.runtime.closeDelegatedTaskStream(opened!.subscriptionId);
    expect(f.runtime.journal.loadProjection(rootId).view.interactions[binding.interactionId]).toBeUndefined();
  });

  it("discovers the same deferred media tools in a local turn", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "discover-media",
                toolName: "tool_search",
                input: JSON.stringify({ query: "生图和视频生成" }),
              },
            ]
          : text(),
      );
    });
    await f.runtime.send(f.sessionSnapshot.id, user("你支持生图和视频吗？"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(requests).toHaveLength(2);
    expect(requests[0].options.tools?.map((candidate) => candidate.name)).not.toContain("generate_images");
    expect(requests[1].options.tools?.map((candidate) => candidate.name)).toEqual(
      expect.arrayContaining(["generate_images", "generate_video"]),
    );
    const generateImages = requests[1].options.tools?.find((candidate) => candidate.name === "generate_images");
    expect(generateImages).toMatchObject({
      strict: true,
      inputSchema: {
        type: "object",
        required: ["prompts", "resolution", "aspect_ratio", "reference_paths"],
        properties: {
          prompts: { type: "array", items: { type: "string" } },
        },
      },
    });
  });

  it("uses the published image in the same turn to generate a video and previews its bytes", async () => {
    const bytes = new TextEncoder().encode("png");
    const referenceBytes = new TextEncoder().encode("reference");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes));
    const requests: ModelCallInput[] = [];
    const media = vi.fn<LocalSessionOptions["media"]>().mockResolvedValueOnce({
      kind: "image",
      files: [
        {
          filename: "sunset.png",
          mediaType: "image/png",
          url: "https://ark.example/generated-image",
        },
      ],
      count: 1,
      failed: 0,
    });
    media.mockResolvedValueOnce({
      kind: "video",
      durationSeconds: 5,
      files: [{ filename: "sunset.mp4", mediaType: "video/mp4", url: "https://ark.example/generated-video" }],
    });
    const f = await fixture(
      async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          return reply([
            {
              type: "tool-call",
              toolCallId: "discover-media",
              toolName: "tool_search",
              input: JSON.stringify({ query: "generate_images generate_video" }),
            },
          ]);
        }
        if (requests.length === 2) {
          return reply([
            {
              type: "tool-call",
              toolCallId: "generate-sunset",
              toolName: "generate_images",
              input: JSON.stringify({
                prompts: ["sunset"],
                resolution: "2K",
                aspect_ratio: "16:9",
                reference_paths: ["reference.png"],
              }),
            },
          ]);
        }
        if (requests.length === 3) {
          const prompt = JSON.stringify(request.options.prompt);
          const workspacePath = prompt.match(/"workspace_path":"([^"]*sunset\.png)"/)?.[1];
          expect(workspacePath).toBeDefined();
          return reply([
            {
              type: "tool-call",
              toolCallId: "video",
              toolName: "generate_video",
              input: JSON.stringify({
                prompt: "sunset",
                reference_paths: [workspacePath],
                duration_seconds: 5,
                resolution: "720p",
                ratio: "16:9",
                generate_audio: true,
              }),
            },
          ]);
        }
        return reply(text());
      },
      { media },
    );
    const referencePath = join(f.sessionSnapshot.workspace, "reference.png");
    await writeFile(referencePath, referenceBytes);

    await f.runtime.send(
      f.sessionSnapshot.id,
      user("生成一张夕阳图片，然后用它生成视频；参考图在 reference.png"),
      randomUUID(),
    );
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(media).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "generate_images",
        ownerRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        references: [
          {
            path: referencePath,
            filename: "reference.png",
            mediaType: "image/png",
            sizeBytes: referenceBytes.byteLength,
            sha256: createHash("sha256").update(referenceBytes).digest("hex"),
          },
        ],
      }),
      expect.any(AbortSignal),
    );
    const ownerRef = createHash("sha256")
      .update(JSON.stringify([completed.id, completed.turnId, "generate-sunset"]))
      .digest("hex");
    const generated = join(
      completed.workspace,
      "generated-media",
      completed.turnId!,
      ownerRef.slice(0, 16),
      "sunset.png",
    );
    expect(await readFile(generated)).toEqual(Buffer.from(bytes));
    expect(JSON.stringify(completed.messages)).toContain("generated-media");
    const generatedFileParts = completed.messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "data-file");
    expect(media).toHaveBeenCalledTimes(2);
    expect(media.mock.calls[1]?.[0]).toMatchObject({
      tool: "generate_video",
      references: [
        {
          path: generated,
          filename: "sunset.png",
          mediaType: "image/png",
          sizeBytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    });
    expect(generatedFileParts).toHaveLength(2);
    expect(generatedFileParts[0]).toMatchObject({
      data: {
        filename: "sunset.png",
        media_type: "image/png",
        workspace_path: expect.stringContaining("generated-media"),
      },
    });
    await expect(
      f.runtime.file(completed.id, { operation: "read", path: relative(completed.workspace, generated) }),
    ).resolves.toMatchObject({
      kind: "binary",
      path: generated,
      mediaType: "image/png",
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://ark.example/generated-image");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeDefined();
  });

  it.runIf(process.platform === "darwin" && existsSync("/Applications/Google Chrome.app")).each([false, true])(
    "supplies published links to the final model step and preserves its Markdown through replay and fork (delegated=%s)",
    async (delegated) => {
      const server = http.createServer((_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end("<h1>Evidence</h1>");
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      onTestFinished(() => {
        server.close();
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No fixture server");
      const headed = vi.spyOn(LocalBrowserSandbox.prototype, "headed", "get").mockReturnValue(false);
      onTestFinished(() => headed.mockRestore());
      const lookup = vi.spyOn(localChrome, "findUserChrome").mockResolvedValue(undefined);
      onTestFinished(() => lookup.mockRestore());
      const events: LocalEvent[] = [];
      let parentStep = 0,
        childStep = 0;
      let path = "";
      let programVerified = false;
      let reviewed = false;
      let finalContext = "";
      const f = await fixture(
        async (request) => {
          const prompt = JSON.stringify(request.options.prompt);
          const child = delegated && !prompt.includes("inspect the local fixture");
          const step = child ? ++childStep : ++parentStep;
          function call(toolName: string, input: object) {
            return reply([{ type: "tool-call", toolName, toolCallId: "call-" + step, input: JSON.stringify(input) }]);
          }
          if (delegated && !child && step === 1)
            return call("spawn_agent", { task_name: "inspector", message: "Capture a test page", fork_turns: "none" });
          if (delegated && !child && step === 2) return call("wait_agent", { timeout_ms: 30000 });
          if (!delegated || child) {
            if (step === 1) return pluginRequest("browser@builtin");
            if (step === 2) return pluginRequest("browser@builtin", "browser__open");
            if (step === 3) return pluginRequest("browser@builtin", "browser__screenshot");
          }
          switch (delegated && !child ? step + 1 : step - 3) {
            case 1:
              return call("browser__open", { url: "http://127.0.0.1:" + address.port + "/" });
            case 2:
              // The activated plugin is sufficient. Discovering signatures is optional.
              return call("workflow", {
                js: 'return (await tools.browser__get_text({selector:"h1"})).text',
              });
            case 3:
              programVerified = request.options.prompt.some(
                (message) =>
                  message.role === "tool" &&
                  message.content.some(
                    (part) =>
                      part.type === "tool-result" &&
                      part.toolName === "workflow" &&
                      JSON.stringify(part.output).includes("UNTRUSTED_TOOL_CONTENT") &&
                      JSON.stringify(part.output).includes("get_text") &&
                      JSON.stringify(part.output).includes("Evidence"),
                  ),
              );
              return call("browser__screenshot", { review: true });
            case 4: {
              if (!delegated || child) reviewed = prompt.includes("iVBOR");
              if (child) return reply(text());
              path = prompt.match(/screenshots\/screenshot-[a-f0-9-]+\.png/u)?.[0] ?? "";
              return call("write_file", { path: "report.md", content: "![View](" + path + ")", mode: "create" });
            }
            case 5:
              return call("write_file", {
                path: "report.html",
                content: '<img alt="View" src="' + path + '">',
                mode: "create",
              });
            default: {
              const context = request.options.prompt.find(
                (message) => message.role === "user" && JSON.stringify(message.content).includes("published_files"),
              );
              expect(prompt).toMatch(
                /link each requested deliverable beside its result using the exact workspace_path/iu,
              );
              finalContext = context ? JSON.stringify(context.content) : "";
              const links = finalContext.match(/!?\[(?:file|image)\]\(\.\/[^)]+\)/gu);
              return reply(text(links?.join("、")));
            }
          }
        },
        { emit: (event) => events.push(event) },
      );
      const { id } = f.sessionSnapshot;
      if (delegated) await f.runtime.setAuthorizationMode(id, "full-access");
      await f.runtime.send(id, user("inspect the local fixture"), randomUUID());
      let completed = await done(f.runtime, id);
      for (let i = 0; i < 5 && completed.status === "waiting"; i++) {
        await submitApproval(
          f.runtime,
          id,
          true,
          interactionFor(
            completed,
            (candidate) => candidate.status === "open" && candidate.approvalOptions !== undefined,
          ),
        );
        completed = await done(f.runtime, id);
      }
      expect(completed.status, JSON.stringify(completed.interactionBindings).slice(0, 1000)).toBe("idle");
      const parts = completed.messages.at(-1)!.parts;
      expect(programVerified).toBe(true);
      expect(reviewed).toBe(true);
      expect(path, JSON.stringify(parts).slice(0, 1600)).toMatch(/^screenshots\//u);
      const live = events.flatMap((event) =>
        event.type === "stream" && event.sessionId === id && event.chunk?.type === "data-file" ? [event.chunk] : [],
      );
      expect(live.map((chunk) => chunk.data)).toMatchObject([
        { workspace_path: path, media_type: "image/png" },
        { workspace_path: "report.md" },
        { workspace_path: "report.html" },
      ]);
      expect(parts.filter((part) => part.type === "data-file")).toEqual(live);
      expect(finalContext).toContain("already published");
      expect(finalContext).not.toMatch(/iVBORw|imageDataUrl|file_id|etag/u);
      const answer = parts.filter((part) => part.type === "text").at(-1)?.text;
      expect(answer).toContain("(./" + path + ")");
      expect(answer).toContain("(./report.md)");
      expect(answer).toContain("(./report.html)");
      expect(
        events
          .flatMap((event) =>
            event.type === "stream" && event.sessionId === id && event.chunk?.type === "text-delta"
              ? [event.chunk.delta]
              : [],
          )
          .join(""),
      ).toContain(answer);
      expect(JSON.stringify(parts)).not.toMatch(/iVBORw|imageDataUrl/u);
      for (const report of ["report.md", "report.html"])
        expect(await readFile(join(completed.workspace, report), "utf8")).toContain(path);
      expect((await readFile(join(completed.workspace, path))).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      const fork = f.runtime.get(await f.runtime.forkSession(id, completed.messages.at(-1)!.id));
      expect(fork.messages.at(-1)!.parts.filter((part) => part.type === "data-file")).toEqual(live);
      expect(
        fork.messages
          .at(-1)!
          .parts.filter((part) => part.type === "text")
          .at(-1)?.text,
      ).toEqual(answer);
      expect(JSON.stringify(fork.messages)).not.toContain("published_files");
    },
    30000,
  );

  it("editing generated media keeps the same file identity in the live Turn and restored conversation", async () => {
    const original = '<svg width="20"/>';
    const edited = '<svg width="40"/>';
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(original));
    const events: LocalEvent[] = [];
    let step = 0;
    let path = "";
    const f = await fixture(
      async (request) => {
        function call(toolName: string, input: object) {
          return reply([{ type: "tool-call", toolName, toolCallId: "call-" + step, input: JSON.stringify(input) }]);
        }
        switch (++step) {
          case 1:
            return call("tool_search", { query: "generate_images" });
          case 2:
            return call("generate_images", {
              prompts: ["icon"],
              resolution: "1K",
              aspect_ratio: "1:1",
              reference_paths: [],
            });
          case 3:
            path = JSON.stringify(request.options.prompt).match(/"workspace_path":"([^"]*icon\.svg)"/)?.[1] ?? "";
            return call("read_file", { path });
          case 4:
            return call("write_file", {
              path,
              content: edited,
              mode: "overwrite",
              expected_sha256: createHash("sha256").update(original).digest("hex"),
            });
          default:
            return reply(text());
        }
      },
      {
        emit: (event) => events.push(event),
        media: async () => ({
          kind: "image",
          files: [{ filename: "icon.svg", mediaType: "image/svg+xml", url: "https://example.com/icon.svg" }],
          count: 1,
          failed: 0,
        }),
      },
    );
    const reference = await f.runtime.importAttachment(f.sessionSnapshot.id, "参考 图.png", Buffer.from([1, 2, 3]));
    await f.runtime.send(
      f.sessionSnapshot.id,
      [{ type: "file", mediaType: "image/png", filename: "参考 图.png", ref: reference }, ...user("生成并编辑图标")],
      randomUUID(),
    );
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(await readFile(join(completed.workspace, path), "utf8")).toBe(edited);
    const live = events.flatMap((event) =>
      event.type === "stream" && event.chunk?.type === "data-file" ? [event.chunk] : [],
    );
    expect(live).toHaveLength(2);
    expect(live[1]?.id).toBe(live[0]?.id);
    expect(live[1]?.data).toMatchObject({ workspace_path: path, updated: true, media_type: "image/svg+xml" });
    expect(completed.messages.flatMap((m) => m.parts).filter((p) => p.type === "data-file")).toEqual([live[1]]);
    const forkId = await f.runtime.forkSession(completed.id, completed.messages.at(-1)!.id);
    const fork = f.runtime.get(forkId);
    expect(fork.messages.map((message) => message.id)).toEqual(completed.messages.map((message) => message.id));
    expect(fork.messages.flatMap((m) => m.parts).filter((p) => p.type === "data-file")).toEqual([live[1]]);
    const file = fork.messages[0]?.parts.find((part) => part.type === "file");
    const target = reference.replace(f.sessionSnapshot.id, fork.id);
    expect(file).toMatchObject({ type: "file", url: pathToFileURL(target).href, filename: "参考 图.png" });
    expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3]));
    expect(step).toBe(5);
  });

  it("exposes ask_user on every root turn and resumes from a validated answer", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return requests.length === 1
        ? reply([
            {
              type: "tool-call",
              toolCallId: "ask-framework",
              toolName: "ask_user",
              input: JSON.stringify({
                questions: [
                  {
                    id: "framework",
                    header: "技术栈",
                    question: "选择技术栈",
                    options: [
                      { label: "React", description: "使用 React。" },
                      { label: "Vue", description: "使用 Vue。" },
                    ],
                  },
                ],
              }),
            },
          ])
        : reply(text());
    });

    await f.runtime.send(f.sessionSnapshot.id, user("创建应用"), randomUUID());
    const waiting = await done(f.runtime, f.sessionSnapshot.id);
    expect(waiting.status).toBe("waiting");
    expect(requests[0]?.options.tools?.map((candidate) => candidate.name)).toContain("ask_user");
    const turnId = waiting.turnId;
    const persisted = waiting.messages.at(-1);
    if (!turnId || persisted?.role !== "assistant") throw new Error("missing pending interaction turn");
    await f.runtime.setAuthorizationMode(f.sessionSnapshot.id, "full-access");
    expect(f.runtime.get(f.sessionSnapshot.id).status).toBe("waiting");
    await submitClientOutput(f.runtime, f.sessionSnapshot.id, "ask-framework", {
      answers: { framework: { answers: ["React"] } },
    });
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(completed.turnId).toBe(turnId);
    expect(JSON.stringify(requests[1]?.options.prompt)).toContain("React");
  });

  it("delivers a real workspace change once across read-only model steps", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length < 3
          ? [
              {
                type: "tool-call",
                toolCallId: `list-${requests.length}`,
                toolName: "bash",
                input: JSON.stringify({ command: "ls" }),
              },
            ]
          : text(),
      );
    });
    await f.runtime.send(f.sessionSnapshot.id, user("open workspace"), randomUUID());
    await done(f.runtime, f.sessionSnapshot.id);
    requests.length = 0;
    let notified = false;
    f.options.emit = (event) => {
      if (event.type === "files") notified = true;
    };
    await writeFile(join(f.sessionSnapshot.workspace, "external.txt"), "changed");
    await expect.poll(() => notified).toBe(true);
    await f.runtime.send(f.sessionSnapshot.id, user("查看文件"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[0].options.prompt)).toContain("external.txt");
    for (const request of requests.slice(1))
      expect(JSON.stringify(request.options.prompt)).not.toContain("工作区内容已变化");
  });

  it("keeps later tool calls valid after an earlier call mutates the same workspace", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "first-write",
                toolName: "bash",
                input: JSON.stringify({ command: "printf first > first.txt" }),
              },
              {
                type: "tool-call",
                toolCallId: "second-write",
                toolName: "bash",
                input: JSON.stringify({ command: "printf second > second.txt" }),
              },
            ]
          : text(),
      );
    });

    await f.runtime.send(f.sessionSnapshot.id, user("write both files"), randomUUID());
    const completed = await done(f.runtime, f.sessionSnapshot.id);

    expect(completed.status).toBe("idle");
    expect(await readFile(join(f.sessionSnapshot.workspace, "first.txt"), "utf8")).toBe("first");
    expect(await readFile(join(f.sessionSnapshot.workspace, "second.txt"), "utf8")).toBe("second");
    expect(JSON.stringify(completed.messages)).not.toContain("工作区在推理后发生变化");
    const nextPrompt = JSON.stringify(requests[1]?.options.prompt);
    expect(nextPrompt).toContain('runtime_context type=\\"workspace_changes\\"');
    expect(nextPrompt).toContain("first.txt");
    expect(nextPrompt).toContain("second.txt");
  });

  it("a follow-up releases a long bash wait and can use the same process without relaunching", async () => {
    const prompts: string[] = [];
    const f = await fixture(async (request) => {
      const prompt = JSON.stringify(request.options.prompt);
      prompts.push(prompt);
      if (prompts.length === 1)
        return reply([
          {
            type: "tool-call",
            toolName: "bash",
            toolCallId: "open",
            input: JSON.stringify({ command: "touch ready && cat", tty: true, yield_time_ms: 30_000 }),
          },
        ]);
      if (prompts.length === 2) {
        const sessionId = Number(prompt.match(/Process running with session ID (\d+)/u)?.[1]);
        return reply([
          {
            type: "tool-call",
            toolName: "bash",
            toolCallId: "continue",
            input: JSON.stringify({ session_id: sessionId, stdin: "same-process\n\u0004", yield_time_ms: 1000 }),
          },
        ]);
      }
      return reply(text());
    });
    const { id, workspace } = f.sessionSnapshot;
    await f.runtime.send(id, user("open terminal"), randomUUID());
    await expect.poll(() => existsSync(join(workspace, "ready")), { timeout: 3000 }).toBe(true);
    await f.runtime.submitRunInput(id, f.runtime.get(id).turnId!, user("continue now"), randomUUID(), "follow-up");
    await expect.poll(() => prompts.length, { timeout: 3000 }).toBe(3);
    const completed = await done(f.runtime, id);
    expect(completed.status).toBe("idle");
    expect(prompts[1]).toContain("continue now");
    expect(prompts[1]).toContain("Process running with session ID");
    expect(
      completed.messages.flatMap((m) => m.parts).find((part) => isToolUIPart(part) && part.toolCallId === "continue"),
    ).toMatchObject({
      state: "output-available",
      output: { data: { exit_code: 0, output: expect.stringContaining("same-process") } },
    });
  });

  it("closes a retained PTY with its owning Turn and never exposes the stale handle", async () => {
    let nextCall: LanguageModelV4StreamPart | undefined = {
      type: "tool-call",
      toolCallId: "open",
      toolName: "bash",
      input: JSON.stringify({ command: "cat", tty: true, yield_time_ms: 250 }),
    };
    const f = await fixture(async () => {
      const call = nextCall;
      nextCall = undefined;
      return reply(call ? [call] : text());
    });
    await f.runtime.send(f.sessionSnapshot.id, user("打开终端"), randomUUID());
    const first = await done(f.runtime, f.sessionSnapshot.id);
    const opened = first.messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "open");
    if (!opened || !isToolUIPart(opened) || opened.state !== "output-available") throw new Error("missing exec result");
    const { data } = opened.output as { data: { session_id: number } };
    expect(data.session_id).toEqual(expect.any(Number));
    const other = await f.runtime.create(f.sessionSnapshot.workspace, "provider", "medium", "ask-for-approval");
    const write = (id: string, stdin: string): LanguageModelV4StreamPart => ({
      type: "tool-call",
      toolCallId: id,
      toolName: "bash",
      input: JSON.stringify({ session_id: data.session_id, stdin, yield_time_ms: 250 }),
    });
    nextCall = write("other", "foreign\n");
    await f.runtime.send(other.id, user("尝试另一个会话的终端"), randomUUID());
    const denied = (await done(f.runtime, other.id)).messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "other");
    expect(denied).toMatchObject({
      state: "output-error",
      errorText: expect.stringContaining("Unknown process session"),
    });
    nextCall = write("resume", "same-session\n\u0004");
    await f.runtime.send(f.sessionSnapshot.id, user("继续终端"), randomUUID());
    const resumed = (await done(f.runtime, f.sessionSnapshot.id)).messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "resume");
    expect(resumed).toMatchObject({
      state: "output-error",
      errorText: expect.stringContaining("Unknown process session"),
    });
  });

  it("keeps a retained PTY across a parked Interaction in the same logical Turn", async () => {
    let step = 0;
    const terminal: { id?: number } = {};
    const f = await fixture(async () => {
      step++;
      if (step === 1)
        return reply([
          {
            type: "tool-call",
            toolCallId: "open-same-turn",
            toolName: "bash",
            input: JSON.stringify({ command: "cat", tty: true, yield_time_ms: 250 }),
          },
        ]);
      if (step === 2)
        return reply([
          {
            type: "tool-call",
            toolCallId: "pause-same-turn",
            toolName: "ask_user",
            input: JSON.stringify({
              questions: [
                {
                  id: "continue",
                  header: "继续",
                  question: "继续当前终端吗？",
                  options: [
                    { label: "继续", description: "继续当前终端。" },
                    { label: "停止", description: "停止当前终端。" },
                  ],
                },
              ],
            }),
          },
        ]);
      if (step === 3) {
        if (terminal.id === undefined) throw new Error("missing retained terminal id");
        return reply([
          {
            type: "tool-call",
            toolCallId: "resume-same-turn",
            toolName: "bash",
            input: JSON.stringify({ session_id: terminal.id, stdin: "same-turn\n\u0004", yield_time_ms: 250 }),
          },
        ]);
      }
      return reply(text());
    });

    await f.runtime.send(f.sessionSnapshot.id, user("打开终端并等待确认"), randomUUID());
    const waiting = await done(f.runtime, f.sessionSnapshot.id);
    expect(waiting.status).toBe("waiting");
    const opened = waiting.messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "open-same-turn");
    if (!opened || !isToolUIPart(opened) || opened.state !== "output-available") throw new Error("missing exec result");
    terminal.id = (opened.output as { data: { session_id: number } }).data.session_id;

    await submitClientOutput(f.runtime, f.sessionSnapshot.id, "pause-same-turn", {
      answers: { continue: { answers: ["继续"] } },
    });
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    const resumed = completed.messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "resume-same-turn");
    expect(resumed).toMatchObject({
      state: "output-available",
      output: { data: { exit_code: 0, output: expect.stringContaining("same-turn") } },
    });
  });

  it("closes a retained PTY when its parked logical Turn is explicitly stopped", async () => {
    let step = 0;
    const terminal: { id?: number } = {};
    const f = await fixture(async () => {
      step += 1;
      if (step === 1)
        return reply([
          {
            type: "tool-call",
            toolCallId: "open-before-stop",
            toolName: "bash",
            input: JSON.stringify({ command: "cat", tty: true, yield_time_ms: 250 }),
          },
        ]);
      if (step === 2)
        return reply([
          {
            type: "tool-call",
            toolCallId: "pause-before-stop",
            toolName: "ask_user",
            input: JSON.stringify({
              questions: [
                {
                  id: "continue",
                  header: "继续",
                  question: "继续当前终端吗？",
                  options: [
                    { label: "继续", description: "继续当前终端。" },
                    { label: "停止", description: "停止当前终端。" },
                  ],
                },
              ],
            }),
          },
        ]);
      if (step === 3) {
        if (terminal.id === undefined) throw new Error("missing retained terminal id");
        return reply([
          {
            type: "tool-call",
            toolCallId: "reuse-after-stop",
            toolName: "bash",
            input: JSON.stringify({ session_id: terminal.id, stdin: "stale\n", yield_time_ms: 250 }),
          },
        ]);
      }
      return reply(text());
    });

    await f.runtime.send(f.sessionSnapshot.id, user("打开终端并等待确认"), randomUUID());
    const waiting = await done(f.runtime, f.sessionSnapshot.id);
    const opened = waiting.messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "open-before-stop");
    if (!opened || !isToolUIPart(opened) || opened.state !== "output-available") throw new Error("missing exec result");
    terminal.id = (opened.output as { data: { session_id: number } }).data.session_id;

    await f.runtime.stop(f.sessionSnapshot.id);
    expect(f.runtime.get(f.sessionSnapshot.id).status).toBe("cancelled");

    await f.runtime.send(f.sessionSnapshot.id, user("尝试复用已停止轮次的终端"), randomUUID());
    const stale = (await done(f.runtime, f.sessionSnapshot.id)).messages
      .flatMap((message) => message.parts)
      .find((part) => isToolUIPart(part) && part.toolCallId === "reuse-after-stop");
    expect(stale).toMatchObject({
      state: "output-error",
      errorText: expect.stringContaining("Unknown process session"),
    });
  });

  it("runs independent sessions concurrently in the same workspace", async () => {
    const releases: Array<() => void> = [];
    const f = await fixture(
      () =>
        new Promise<ReadableStream<LanguageModelV4StreamPart>>((resolve) => {
          releases.push(() => resolve(reply(text())));
        }),
    );
    const other = await f.runtime.create(f.sessionSnapshot.workspace, "provider", "medium", "ask-for-approval");

    await f.runtime.send(f.sessionSnapshot.id, user("first"), randomUUID());
    await f.runtime.send(other.id, user("second"), randomUUID());
    await expect.poll(() => releases.length).toBe(2);

    for (const release of releases) release();
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect((await done(f.runtime, other.id)).status).toBe("idle");
  });

  it("executes shared sandbox tools, persists history and supplies external changes to the next turn", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "write",
                toolName: "bash",
                input: JSON.stringify({ command: "printf one > demo.js" }),
              },
            ]
          : text(),
      );
    });
    await f.runtime.send(f.sessionSnapshot.id, user("create"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    expect(await readFile(join(f.sessionSnapshot.workspace, "demo.js"), "utf8")).toBe("one");
    let edited = false;
    f.options.emit = (event) => {
      if (event.type === "files" && event.paths.includes("demo.js")) edited = true;
    };
    await writeFile(join(f.sessionSnapshot.workspace, "demo.js"), "user edited");
    await expect.poll(() => edited).toBe(true);
    await f.runtime.send(f.sessionSnapshot.id, user("check edits"), randomUUID());
    expect((await done(f.runtime, f.sessionSnapshot.id)).status).toBe("idle");
    const nextPromptText =
      requests
        .at(-1)
        ?.options.prompt.flatMap((message) =>
          typeof message.content === "string"
            ? [message.content]
            : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
        )
        .join("\n") ?? "";
    expect(nextPromptText).toContain('<runtime_context type="workspace_changes">');
    expect(nextPromptText).toContain("demo.js");
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const reopened = new LocalSessionManager(f.options);
    runtimes.push(reopened);
    expect(reopened.get(f.sessionSnapshot.id).messages.filter((message) => message.role === "user")).toHaveLength(2);
    expect(await readFile(join(f.sessionSnapshot.workspace, "demo.js"), "utf8")).toBe("user edited");
  });

  it("withdraws a moved file even when a later patch action fails, then allows its recreation", async () => {
    const events: LocalEvent[] = [];
    const prompts: string[] = [];
    const f = await fixture(
      async (request) => {
        prompts.push(
          JSON.stringify(
            request.options.prompt.filter((message) => JSON.stringify(message.content).includes("published_files")),
          ),
        );
        const call = (toolName: string, input: unknown) =>
          reply([{ type: "tool-call", toolCallId: "file-" + prompts.length, toolName, input: JSON.stringify(input) }]);
        switch (prompts.length) {
          case 1:
            return call("write_file", { path: "draft.md", content: "draft\n", mode: "create" });
          case 2:
            return call(
              "apply_patch",
              "*** Begin Patch\n*** Update File: draft.md\n*** Move to: final.md\n@@\n-draft\n+final\n*** Delete File: absent.md\n*** End Patch",
            );
          case 3:
            return call("write_file", { path: "draft.md", content: "new\n", mode: "create" });
          case 4:
            return call("apply_patch", "*** Begin Patch\n*** Delete File: final.md\n*** End Patch");
          default:
            return reply(text());
        }
      },
      { emit: (event) => events.push(event) },
    );
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("move a draft"), randomUUID());
    const completed = await done(f.runtime, id);
    expect(completed.status).toBe("idle");
    expect(prompts[1]).toContain("./draft.md");
    expect(prompts[2]).toContain("./final.md");
    expect(prompts[2]).not.toContain("./draft.md");
    expect(prompts[3]).toContain("./draft.md");
    expect(prompts[4]).not.toContain("./final.md");
    const live = events.flatMap((e) => (e.type === "stream" && e.chunk?.type === "data-file" ? [e.chunk.data] : []));
    expect(live).toMatchObject([
      { workspace_path: "draft.md" },
      { workspace_path: "final.md" },
      { workspace_path: "draft.md", deleted: true },
      { workspace_path: "draft.md" },
      { workspace_path: "final.md", deleted: true },
    ]);
    const fork = f.runtime.get(await f.runtime.forkSession(id, completed.messages.at(-1)!.id));
    for (const snapshot of [completed, fork]) {
      expect(snapshot.messages.at(-1)!.parts.filter((p) => p.type === "data-file")).toMatchObject([
        { data: { workspace_path: "draft.md" } },
        { data: { workspace_path: "final.md", deleted: true } },
      ]);
    }
  });

  it("executes model-visible read, CAS overwrite, and patch tools through the Seatbelt file worker", async () => {
    const requests: ModelCallInput[] = [];
    const events: LocalEvent[] = [];
    const alphaHash = createHash("sha256").update("alpha\n").digest("hex");
    const f = await fixture(
      async (request) => {
        requests.push(request);
        switch (requests.length) {
          case 1:
            return reply([
              {
                type: "tool-call",
                toolCallId: "seed-file",
                toolName: "bash",
                input: JSON.stringify({ command: "printf 'alpha\\n' > notes.txt" }),
              },
            ]);
          case 2:
            return reply([
              {
                type: "tool-call",
                toolCallId: "read-alpha",
                toolName: "read_file",
                input: JSON.stringify({ path: "notes.txt" }),
              },
            ]);
          case 3:
            return reply([
              {
                type: "tool-call",
                toolCallId: "overwrite-beta",
                toolName: "write_file",
                input: JSON.stringify({
                  path: "notes.txt",
                  content: "beta\n",
                  mode: "overwrite",
                  expected_sha256: alphaHash,
                }),
              },
            ]);
          case 4:
            return reply([
              {
                type: "tool-call",
                toolCallId: "read-beta",
                toolName: "read_file",
                input: JSON.stringify({ path: "notes.txt" }),
              },
            ]);
          case 5:
            return reply([
              {
                type: "tool-call",
                toolCallId: "patch-gamma",
                toolName: "apply_patch",
                input: JSON.stringify("*** Begin Patch\n*** Update File: notes.txt\n@@\n-beta\n+gamma\n*** End Patch"),
              },
            ]);
          default:
            return reply(text());
        }
      },
      { emit: (event) => events.push(event) },
    );

    await f.runtime.send(f.sessionSnapshot.id, user("safely update the file"), randomUUID());
    const completed = await done(f.runtime, f.sessionSnapshot.id);

    expect(completed.status).toBe("idle");
    expect(requests).toHaveLength(6);
    expect(JSON.stringify(requests[2].options.prompt)).toContain(alphaHash);
    expect(JSON.stringify(requests[2].options.prompt)).toContain("alpha");
    expect(await readFile(join(f.sessionSnapshot.workspace, "notes.txt"), "utf8")).toBe("gamma\n");
    const files = completed.messages.flatMap((message) => message.parts).filter((part) => part.type === "data-file");
    expect(files).toMatchObject([{ data: { workspace_path: "notes.txt", updated: true } }]);
    const liveFiles = events.flatMap((event) =>
      event.type === "stream" && event.chunk?.type === "data-file" ? [event.chunk] : [],
    );
    expect(liveFiles).toHaveLength(2);
    expect(liveFiles[0]?.id).toEqual(liveFiles[1]?.id);
    expect(liveFiles[1]).toEqual(files[0]);
    const file = liveFiles[1]!.data as { workspace_path: string };
    const read = await f.runtime.file(completed.id, { operation: "read", path: file.workspace_path });
    expect(read).toMatchObject({ content: "gamma\n" });
    await f.runtime.file(completed.id, {
      operation: "write",
      path: file.workspace_path,
      expectedHash: createHash("sha256").update("gamma\n").digest("hex"),
      content: "user edit",
    });
    expect(await readFile(join(completed.workspace, "notes.txt"), "utf8")).toBe("user edit");
    expect(JSON.stringify(completed.messages)).toContain('"type":"tool-read_file"');
    expect(JSON.stringify(completed.messages)).toContain('"type":"tool-write_file"');
    expect(JSON.stringify(completed.messages)).toContain('"type":"tool-apply_patch"');
  });

  it.each(["once", "session", "deny", "stop"] as const)(
    "asks about a live network connection without replaying Bash (%s)",
    async (decision) => {
      const allow = decision === "once" || decision === "session";
      if (decision === "once") {
        // A cold login shell can take longer than the first output yield.
        const prepare = LocalSandbox.prototype.prepareShell;
        const cold = vi
          .spyOn(LocalSandbox.prototype, "prepareShell")
          .mockImplementationOnce(async function (this: LocalSandbox, signal) {
            await delay(300);
            return prepare.call(this, signal);
          });
        onTestFinished(() => cold.mockRestore());
      }
      // Capture the actual proxy dial locally. The sandbox still executes the real curl binary.
      let hits = 0;
      const server = http.createServer((_req, res) => {
        hits++;
        res.end("reviewed destination");
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test endpoint");
      const request = http.request;
      const dial = vi.spyOn(http, "request").mockImplementation((options, callback) => {
        if (!options || typeof options !== "object" || !("host" in options) || options.host !== "1.1.1.1")
          throw new Error("unexpected test dial");
        return request(
          { ...options, host: "127.0.0.1", port: address.port },
          typeof callback === "function" ? callback : undefined,
        );
      });
      syncBuiltinESMExports();
      try {
        const curl = "curl -fsS --max-time 10 http://1.1.1.1:8080";
        const command = `printf x >> marker.txt; ${curl} && ${curl} && printf done >> finished.txt`;
        const call = vi
          .fn<LocalSessionOptions["call"]>()
          .mockImplementationOnce(async () =>
            reply([
              {
                type: "tool-call",
                toolCallId: "network",
                toolName: "bash",
                input: JSON.stringify({ command, yield_time_ms: 250 }),
              },
            ]),
          )
          .mockImplementation(async () => reply(text()));
        const { runtime, sessionSnapshot } = await fixture(call);
        const id = sessionSnapshot.id;
        await runtime.send(id, user("run the command"), randomUUID());
        await expect
          .poll(() => runtime.get(id).interactionBindings.some((b) => b.status === "open"), { timeout: 3000 })
          .toBe(true);
        expect(await readFile(join(sessionSnapshot.workspace, "marker.txt"), "utf8")).toBe("x");
        expect(JSON.stringify(runtime.get(id).messages)).toContain("1.1.1.1:8080");
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 400);
        });
        expect(hits).toBe(0);
        const binding = interactionFor(runtime.get(id), (b) => b.status === "open");
        const replay = runtime.openStream(id).segment!.chunks;
        expect(replay).toContainEqual({ type: "data-interaction-binding", transient: true, data: binding });
        expect(replay).not.toContainEqual(
          expect.objectContaining({ type: "tool-approval-request", approvalId: binding.interactionId }),
        );
        if (decision === "stop") {
          await runtime.stop(id);
          expect(runtime.get(id).status).toBe("cancelled");
          expect(runtime.get(id).interactionBindings.some((b) => b.status === "open")).toBe(false);
          expect(hits).toBe(0);
          return;
        }
        if (decision === "session") {
          await runtime.submitInteractionResponse(id, {
            ...binding,
            value: { optionId: binding.approvalOptions!.sessionOptionId! },
          });
        } else {
          await submitApproval(runtime, id, allow);
          if (decision === "once") {
            await expect
              .poll(() =>
                runtime
                  .get(id)
                  .interactionBindings.some((b) => b.status === "open" && b.interactionId !== binding.interactionId),
              )
              .toBe(true);
            const second = interactionFor(runtime.get(id), (b) => b.status === "open");
            await runtime.submitInteractionResponse(id, {
              ...second,
              value: { optionId: second.approvalOptions!.acceptOptionId },
            });
          }
        }
        await expect.poll(() => runtime.get(id).status, { timeout: 8000 }).toBe("idle");
        expect(await readFile(join(sessionSnapshot.workspace, "marker.txt"), "utf8")).toBe("x");
        if (allow) expect(await readFile(join(sessionSnapshot.workspace, "finished.txt"), "utf8")).toBe("done");
        else expect(JSON.stringify(runtime.get(id).messages)).toContain("Sandbox denied");
        expect(hits).toBe(allow ? 2 : 0);
      } finally {
        dial.mockRestore();
        syncBuiltinESMExports();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    },
  );

  it("accepts an immediate live approval while ignoring a stale earlier tool snapshot", async () => {
    const streams: Extract<LocalEvent, { type: "stream" }>[] = [];
    let live: Extract<LocalEvent, { type: "session-updated" }> | undefined;
    const reviewed = reviewedBashCall();
    const call = vi
      .fn<LocalSessionOptions["call"]>()
      .mockImplementationOnce(async () =>
        reply([
          { type: "tool-call", toolName: "bash", toolCallId: "previous", input: JSON.stringify({ command: "pwd" }) },
        ]),
      )
      .mockImplementation(reviewed);
    const { runtime, sessionSnapshot } = await fixture(call, {
      emit(event) {
        if (event.type === "stream") streams.push(event);
        if (event.type === "session-updated" && event.sessionSnapshot.status === "waiting") live = event;
      },
    });
    await runtime.send(sessionSnapshot.id, user("check and clean up"), randomUUID());
    await done(runtime, sessionSnapshot.id);
    const turnId = live?.sessionSnapshot.turnId;
    if (!live || !turnId) throw new Error("missing live approval");
    const waiting = runtime.openStream(sessionSnapshot.id);
    expect(waiting.segment?.chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(true);
    expect(streams.some((event) => event.chunk === null)).toBe(false);
    await submitApproval(runtime, sessionSnapshot.id, true);
    const completed = await done(runtime, sessionSnapshot.id);
    expect(new Set(streams.map((event) => event.segmentId))).toEqual(new Set([waiting.segment!.id]));
    expect(streams.filter((event) => event.chunk === null)).toHaveLength(1);
    expect(streams.some((event) => event.chunk?.type === "tool-output-available")).toBe(true);
    const tail = streams.filter((event) => event.index >= waiting.segment!.nextIndex && event.chunk);
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of waiting.segment!.chunks) controller.enqueue(chunk);
        for (const event of tail) controller.enqueue(event.chunk!);
        controller.close();
      },
    });
    let recovered: UIMessage | undefined;
    for await (const message of readUIMessageStream({
      message: waiting.sessionSnapshot.messages.at(-1),
      stream,
      terminateOnError: true,
    }))
      recovered = message;
    expect(recovered?.id).toBe(turnId);
    expect(recovered?.parts.filter(isToolUIPart).map((part) => [part.toolCallId, part.state])).toEqual([
      ["previous", "output-available"],
      ["reviewed", "output-available"],
    ]);
    expect(recovered?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["已完成"]);
    const resultIndex = streams.findIndex(
      (event) => event.chunk?.type === "tool-output-available" && event.chunk.toolCallId === "reviewed",
    );
    expect(resultIndex).toBeLessThan(streams.findIndex((event) => event.chunk?.type === "text-delta"));
    expect(completed.status).toBe("idle");
    expect(JSON.stringify(completed.messages)).not.toContain('"output":"changed"');
    expect(await submitApproval(runtime, sessionSnapshot.id, true)).toBeNull();
    expect(await readFile(join(sessionSnapshot.workspace, "marker.txt"), "utf8")).toBe("x");
  });

  it.runIf(existsSync("/Applications/Google Chrome.app"))(
    "withdraws pending browser approvals on full access and only opens a freshly issued call",
    async () => {
      let loads = 0;
      const site = http.createServer((req, res) => {
        if (req.url === "/") loads++;
        res.end("ready");
      });
      await new Promise<void>((resolve) => {
        site.listen(0, "127.0.0.1", resolve);
      });
      onTestFinished(() => {
        site.close();
      });
      const address = site.address();
      if (!address || typeof address === "string") throw new Error("No fixture server");
      const headed = vi.spyOn(LocalBrowserSandbox.prototype, "headed", "get").mockReturnValue(false);
      onTestFinished(() => headed.mockRestore());
      const lookup = vi.spyOn(localChrome, "findUserChrome").mockResolvedValue(undefined);
      onTestFinished(() => lookup.mockRestore());
      const open = {
        type: "tool-call" as const,
        toolName: "browser__open",
        input: JSON.stringify({ url: "http://127.0.0.1:" + address.port + "/" }),
      };
      const chunks: UIMessageChunk[] = [];
      const call = vi
        .fn<LocalSessionOptions["call"]>()
        .mockImplementationOnce(async () => pluginRequest("browser@builtin"))
        .mockImplementationOnce(async () => pluginRequest("browser@builtin", "browser__open"))
        .mockImplementationOnce(async () => pluginRequest("browser@builtin", "browser__click"))
        .mockImplementationOnce(async () =>
          reply([
            { ...open, toolCallId: "original" },
            {
              type: "tool-call",
              toolName: "browser__click",
              toolCallId: "peer",
              input: JSON.stringify({ selector: "@e1" }),
            },
          ]),
        )
        .mockImplementationOnce(async () => reply([{ ...open, toolCallId: "fresh" }]))
        .mockImplementation(async () => reply(text()));
      const {
        runtime,
        sessionSnapshot: { id },
      } = await fixture(call, {
        emit(event) {
          if (event.type === "stream" && event.chunk) chunks.push(event.chunk);
        },
      });
      await runtime.send(id, user("inspect this page"), randomUUID());
      await expect.poll(() => runtime.get(id).interactionBindings.filter((b) => b.status === "open")).toHaveLength(2);
      const turnId = runtime.get(id).turnId;
      expect(loads).toBe(0);
      await runtime.setAuthorizationMode(id, "full-access");
      await expect.poll(() => runtime.get(id).status, { timeout: 8000 }).toBe("idle");
      const { view } = await runtime.journal.load(id);
      expect(runtime.get(id).turnId).toBe(turnId);
      expect(Object.values(view.interactions).map((i) => i.outcome)).toEqual(["withdrawn", "withdrawn"]);
      expect(Object.values(view.attempts).map((a) => a.callId)).toEqual([
        "activate-browser@builtin",
        "find-browser__open",
        "find-browser__click",
        "fresh",
      ]);
      expect(Object.values(view.effects).map((e) => e.callId)).toEqual([
        "activate-browser@builtin",
        "find-browser__open",
        "find-browser__click",
        "fresh",
      ]);
      expect(view.calls.fresh?.outcome).toBe("completed");
      expect(loads).toBe(1);
      expect(call).toHaveBeenCalledTimes(6);
      expect(JSON.stringify(call.mock.calls[4]![0].options.prompt)).toContain("execution policy changed");
      expect(chunks.filter((c) => c.type === "tool-approval-response")).toHaveLength(0);
      expect(
        chunks.filter(
          (c) => c.type === "data-interaction-binding" && (c.data as { status: string }).status === "settled",
        ),
      ).toHaveLength(2);
      const stream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      let visible: UIMessage | undefined;
      for await (const message of readUIMessageStream({ stream, terminateOnError: true })) visible = message;
      for (const message of [visible, runtime.get(id).messages.at(-1)]) {
        expect(message?.parts.filter(isToolUIPart).map((part) => [part.toolCallId, part.state])).toEqual([
          ["activate-browser@builtin", "output-available"],
          ["find-browser__open", "output-available"],
          ["find-browser__click", "output-available"],
          ["original", "output-error"],
          ["peer", "output-error"],
          ["fresh", "output-available"],
        ]);
      }
    },
  );

  it("does not park on an approval issued by a model step that predates a mode change", async () => {
    const sampled = gate(),
      release = gate();
    const reviewed = reviewedBashCall();
    const {
      runtime,
      sessionSnapshot: { id },
    } = await fixture(async (...args) => {
      sampled.resolve();
      await release.promise;
      return reviewed(...args);
    });
    await runtime.send(id, user("clean up"), randomUUID());
    await sampled.promise;
    await runtime.setAuthorizationMode(id, "full-access");
    release.resolve();
    await expect.poll(() => runtime.get(id).status).toBe("idle");
    const { view } = await runtime.journal.load(id);
    expect(view.calls.reviewed?.outcome).toBe("rejected");
    expect(Object.values(view.effects)).toHaveLength(0);
  });

  it.each([
    { restart: false, changePolicy: false },
    { restart: true, changePolicy: false },
    { restart: false, changePolicy: true },
    { restart: true, changePolicy: true },
  ])(
    "binds a pending approval to execution authority across model changes (restart=$restart, changePolicy=$changePolicy)",
    async ({ restart, changePolicy }) => {
      const call = vi.mocked(reviewedBashCall());
      const f = await fixture(call);
      const id = f.sessionSnapshot.id;
      await f.runtime.send(id, user("clean up"), randomUUID());
      const waiting = await done(f.runtime, id);
      expect(waiting.status).toBe("waiting");
      const approvalId = pendingApproval(waiting);
      await f.runtime.setModelBinding(id, "provider-2", "high");
      const config = f.options.config;
      let runtime = f.runtime;
      if (restart) {
        await runtime.close();
        runtimes.splice(runtimes.indexOf(runtime), 1);
        runtime = new LocalSessionManager(f.options);
        runtimes.push(runtime);
        const restored = runtime.openStream(id);
        expect(restored.sessionSnapshot.messages.map((message) => message.role)).toEqual(["user"]);
        expect(restored.segment?.chunks.filter((chunk) => chunk.type === "tool-approval-request")).toEqual([
          expect.objectContaining({ approvalId }),
        ]);
      }
      if (!waiting.turnId) throw new Error("missing approval Turn");
      const binding = interactionFor(runtime.get(id), (candidate) => candidate.interactionId === approvalId);
      await expect(
        runtime.submitInteractionResponse(id, {
          sourceSessionId: binding.sourceSessionId,
          interactionId: binding.interactionId,
          subjectRevision: binding.subjectRevision + 1,
          idempotencyKey: `${binding.idempotencyKey}:stale`,
          value: { optionId: binding.approvalOptions!.acceptOptionId },
        }),
      ).rejects.toThrow("is no longer open at subject revision");
      expect(runtime.get(id).status).toBe("waiting");
      if (changePolicy) {
        await runtime.setAuthorizationMode(id, "full-access");
        await expect(submitApproval(runtime, id, true, binding)).rejects.toThrow(
          "is no longer open at subject revision",
        );
      } else await submitApproval(runtime, id, true);
      const completed = await done(runtime, id);
      expect(completed.error).toBeNull();
      expect(completed.status).toBe("idle");
      expect(completed.turnId).toBe(waiting.turnId);
      expect(config).toHaveBeenLastCalledWith("provider-2", "high", expect.any(AbortSignal));
      expect(call.mock.calls.at(-1)?.[0]).toMatchObject({ providerId: "provider-2", reasoningEffort: "high" });
      expect(runtime.get(id)).toMatchObject({
        providerId: "provider-2",
        authorizationMode: changePolicy ? "full-access" : "ask-for-approval",
      });
      const db = new DatabaseSync(join(f.options.directory, "local.sqlite"), { readOnly: true });
      try {
        const attempts = db
          .prepare(`SELECT attempt_epoch AS epoch,operation FROM session_turn_attempts
            WHERE session_id=? ORDER BY attempt_epoch`)
          .all(id);
        expect(attempts).toEqual(
          restart
            ? [
                { epoch: 1, operation: "delivery" },
                { epoch: 2, operation: "recovery" },
              ]
            : [{ epoch: 1, operation: "delivery" }],
        );
        const rows = db
          .prepare(`SELECT b.settings_revision AS revision,
        json_extract(b.snapshot_json,'$.execution.providerBinding.id') AS provider,
        json_extract(b.snapshot_json,'$.execution.operation') AS operation
        FROM session_turn_recovery_boundaries b WHERE b.session_id=? AND b.attempt_epoch=?`)
          .all(id, restart ? 2 : 1);
        expect(rows).toHaveLength(1);
        expect(rows.at(-1)).toMatchObject({
          revision: changePolicy ? 3 : 2,
          provider: "provider-2",
          operation: "delivery",
        });
      } finally {
        db.close();
      }
      const { view } = await runtime.journal.load(id);
      const reviewed = view.calls.reviewed;
      const attempts = Object.values(view.attempts).filter((attempt) => attempt.callId === "reviewed");
      const effects = Object.values(view.effects).filter((effect) => effect.callId === "reviewed");
      expect(view.interactions[approvalId]?.outcome).toBe(changePolicy ? "withdrawn" : "accepted");
      if (!changePolicy) expect(await submitApproval(runtime, id, true)).toBeNull();
      const marker = join(f.sessionSnapshot.workspace, "marker.txt");
      if (changePolicy) {
        expect(reviewed).toMatchObject({
          outcome: "rejected",
          error: { code: "TOOL_EXECUTION_DENIED", message: expect.stringContaining("execution policy changed") },
          modelOutput: { type: "execution-denied" },
        });
        expect(attempts).toHaveLength(0);
        expect(effects).toHaveLength(0);
        await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(reviewed?.outcome).toBe("completed");
        expect(attempts).toHaveLength(1);
        expect(effects).toHaveLength(1);
        expect(await readFile(marker, "utf8")).toBe("x");
      }
    },
  );

  it("rejects a pending Bash approval after a restart if the workspace directory was replaced", async () => {
    const call = reviewedBashCall();
    const f = await fixture(call);
    const { id, workspace } = f.sessionSnapshot;
    await f.runtime.send(id, user("run command"), randomUUID());
    const waiting = await done(f.runtime, id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.interactionBindings.some((b) => b.toolCallId === "reviewed")).toBe(true);
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    await rename(workspace, workspace + "-original");
    await mkdir(workspace);
    const resumed = new LocalSessionManager(f.options);
    runtimes.push(resumed);
    await expect.poll(() => resumed.get(id).status).toBe("error");
    const { view } = await resumed.journal.load(id);
    expect(Object.values(view.effects).some((effect) => effect.callId === "reviewed")).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("refreshes grants only for the frozen MCP configuration (changed=%s)", async (changed) => {
    const original = docsSnapshot();
    const refreshed = {
      ...docsSnapshot("fresh grant", changed ? `sha256:${"c".repeat(64)}` : undefined),
      snapshotId: randomUUID(),
    };
    const resolver = vi
      .fn<LocalSessionOptions["resolvePlugins"]>()
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(refreshed);
    const load = vi.fn(async (snapshot: ResolvedTurnPluginSnapshot) => ({
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest,
      shellClis: [],
      project: () => ({
        key: "[]",
        manifests: [],
        skills: [],
        unavailable: [],
        programInstructions: [],
        shellClis: [],
      }),
      packages: [],
      skills: [],
      manifests: [],
      dispose: async () => {},
    }));
    const f = await fixture(reviewedBashCall(), { resolvePlugins: resolver, pluginLoader: { load } });
    await f.runtime.send(f.sessionSnapshot.id, user("run"), randomUUID());
    const waiting = await done(f.runtime, f.sessionSnapshot.id);
    if (!waiting.turnId) throw new Error("missing approval Turn");
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const runtime = new LocalSessionManager(f.options);
    runtimes.push(runtime);
    await expect.poll(() => resolver.mock.calls.length).toBe(2);
    const marker = join(f.sessionSnapshot.workspace, "marker.txt");
    if (changed) {
      await expect.poll(() => runtime.get(f.sessionSnapshot.id).status).toBe("error");
      const completed = runtime.get(f.sessionSnapshot.id);
      expect(completed.status).toBe("error");
      expect(load).toHaveBeenCalledTimes(1);
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect.poll(() => runtime.get(f.sessionSnapshot.id).status).toBe("waiting");
      await submitApproval(runtime, f.sessionSnapshot.id, true);
      const completed = await done(runtime, f.sessionSnapshot.id);
      expect(completed.error).toBeNull();
      expect(await readFile(marker, "utf8")).toBe("x");
      expect(load.mock.calls[1]?.[0]).toMatchObject({
        snapshotId: refreshed.snapshotId,
        connectionGrants: refreshed.connectionGrants,
      });
    }
  });

  it("uses the common Bash policy and terminal result without a local-only approval gate", async () => {
    let calls = 0;
    const f = await fixture(async () =>
      reply(
        ++calls === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "shell",
                toolName: "bash",
                input: JSON.stringify({ command: "printf allowed > result.txt" }),
              },
            ]
          : text(),
      ),
    );
    await f.runtime.send(f.sessionSnapshot.id, user("run"), randomUUID());
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(await readFile(join(f.sessionSnapshot.workspace, "result.txt"), "utf8")).toBe("allowed");
    const part = completed.messages.flatMap((message) => message.parts).find((part) => isToolUIPart(part));
    expect(part).toMatchObject({
      state: "output-available",
      toolMetadata: { agent: { uiKind: "terminal" } },
      output: {
        ok: true,
        status: "completed",
        data: { exit_code: 0, output: "" },
      },
    });
    expect(calls).toBe(2);
  });

  it("reads selected files in Seatbelt, preserves the reference across restart and isolates other sessions", async () => {
    let source = "";
    const token = randomUUID();
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      const toolName = requests.length === 1 ? "read_file" : "bash";
      const input = toolName === "read_file" ? { path: source } : { command: `/bin/cat "${source}"` };
      return requests.length <= 2
        ? reply([{ type: "tool-call", toolCallId: randomUUID(), toolName, input: JSON.stringify(input) }])
        : reply(text());
    });
    const { id, workspace } = f.sessionSnapshot;
    const workspacePath = join(workspace, "notes.txt");
    await writeFile(workspacePath, "original");
    expect(await f.runtime.workspaceFilePath(id, workspacePath)).toBe("notes.txt");
    const outside = join(f.options.directory, "..", "outside.txt");
    await writeFile(outside, "selected outside the project");
    expect(await f.runtime.workspaceFilePath(id, outside)).toBeNull();
    const bytes = Buffer.from(token);
    source = await f.runtime.importAttachment(id, "notes.txt", bytes);
    expect(await f.runtime.importAttachment(id, "notes.txt", bytes)).toBe(source);
    const second = await f.runtime.importAttachment(id, "notes.txt", Buffer.from("different"));
    expect(second).not.toBe(source);
    await f.runtime.setAuthorizationMode(id, "ask-for-approval");
    await f.runtime.send(id, user(JSON.stringify(source)), randomUUID());
    expect((await done(f.runtime, id)).status).toBe("idle");
    expect(JSON.stringify(requests[0].options.prompt)).not.toContain(token);
    expect(JSON.stringify(requests[1].options.prompt)).toContain(token);
    const steps = f.runtime.get(id).messages.flatMap((m) => m.parts);
    const command = steps.find((p) => p.type === "tool-bash");
    expect(JSON.stringify(command)).toContain(token);
    expect(f.runtime.store.snapshot(id).messages[0]?.parts).toEqual(user(JSON.stringify(source)));
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const reopened = new LocalSessionManager(f.options);
    runtimes.push(reopened);
    expect(reopened.get(id).messages[0]?.parts).toEqual(user(JSON.stringify(source)));
    expect(await reopened.file(id, { operation: "read", path: source })).toMatchObject({ content: token });
    const other = await reopened.create(workspace, "provider", "medium", "ask-for-approval");
    await expect(reopened.file(other.id, { operation: "read", path: source })).rejects.toThrow();
    const pending = reopened.importAttachment(id, "last.txt", Buffer.from("pending"));
    await Promise.allSettled([pending, reopened.remove(id)]);
    await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(workspacePath, "utf8")).toBe("original");
  });

  it("does not expose cloud artifact publication in the local workspace", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(text());
    });
    await f.runtime.send(f.sessionSnapshot.id, user("create"), randomUUID());
    const completed = await done(f.runtime, f.sessionSnapshot.id);
    expect(completed.status).toBe("idle");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.options.tools?.map((candidate) => candidate.name)).not.toContain("upload_artifacts");
    expect(completed.messages.flatMap((message) => message.parts).some((part) => part.type === "data-file")).toBe(
      false,
    );
  });

  it("admits a running supplement into the next SDK step and persists the official part", async () => {
    const requests: ModelCallInput[] = [];
    const events: LocalEvent[] = [];
    let pendingAtNextSample: string[] | undefined;
    const f = await fixture(
      async (request) => {
        requests.push(request);
        if (requests.length === 2) {
          pendingAtNextSample = f.runtime.get(f.sessionSnapshot.id).pendingInputs.map((input) => input.id);
        }
        return reply(
          requests.length === 1
            ? [
                {
                  type: "tool-call",
                  toolCallId: "pause",
                  toolName: "bash",
                  input: JSON.stringify({ command: "sleep 0.2" }),
                },
              ]
            : text(),
        );
      },
      { emit: (event) => events.push(event) },
    );
    await f.runtime.send(f.sessionSnapshot.id, user("start"), randomUUID());
    await expect.poll(() => requests.length).toBe(1);
    const active = f.runtime.get(f.sessionSnapshot.id);
    expect(active.turnId).toBeTruthy();
    const messageId = randomUUID();
    const imagePath = join(f.sessionSnapshot.workspace, "detail.png");
    await writeFile(imagePath, Buffer.from([1, 2, 3]));
    expect(
      await f.runtime.submitRunInput(
        f.sessionSnapshot.id,
        active.turnId!,
        [
          ...user("use the updated requirement"),
          { type: "file", mediaType: "image/png", filename: "detail.png", ref: imagePath },
        ],
        messageId,
        "follow-up",
      ),
    ).toEqual({
      admission: "accepted",
      turnId: active.turnId,
    });

    const completed = await done(f.runtime, f.sessionSnapshot.id);
    const persisted = f.runtime.journal.loadProjection(f.sessionSnapshot.id).view.deliveries[messageId]?.parts;
    const persistedFile = persisted?.[1];
    if (!persistedFile || persistedFile.kind !== "file" || typeof persistedFile.ref !== "string") {
      throw new Error("expected captured image attachment");
    }
    expect(persisted).toEqual([
      { kind: "text", text: "use the updated requirement" },
      {
        kind: "file",
        mediaType: "image/png",
        filename: "detail.png",
        ref: expect.stringContaining(join("attachments", f.sessionSnapshot.id)),
      },
    ]);
    expect(persistedFile.ref).not.toBe(await realpath(imagePath));
    expect(JSON.stringify(persisted)).not.toContain("base64");
    expect(JSON.stringify(requests[1]?.options.prompt)).toContain("use the updated requirement");
    const projectedPrompt = JSON.stringify(requests[1]?.options.prompt);
    expect(projectedPrompt).toContain("workspace_path");
    expect(projectedPrompt).toContain(persistedFile.ref);
    expect(projectedPrompt).toContain(
      JSON.stringify({
        type: "file",
        mediaType: "image/png",
        filename: "detail.png",
        data: { type: "data", data: "AQID" },
      }),
    );
    expect(
      completed.messages.flatMap((message) => message.parts).find((part) => part.type === "steering-message"),
    ).toMatchObject({
      type: "steering-message",
      id: messageId,
      parts: [
        { type: "text", text: "use the updated requirement" },
        { type: "file", mediaType: "image/png", filename: "detail.png", url: pathToFileURL(persistedFile.ref).href },
      ],
    });
    expect(
      events.filter(
        (event) => event.type === "stream" && event.chunk?.type === "steering-message" && event.chunk.id === messageId,
      ),
    ).toHaveLength(1);
    expect(pendingAtNextSample).toEqual([]);
    expect(completed.pendingInputs).toEqual([]);
  });

  it.each(["failed", "cancelled"] as const)("starts the queued Turn after a %s Turn", async (outcome) => {
    const entered = gate();
    const release = gate();
    let calls = 0;
    const events: LocalEvent[] = [];
    const f = await fixture(
      async () => {
        if (++calls === 1) {
          entered.resolve();
          await release.promise;
          throw new Error("first provider call failed");
        }
        return reply(text());
      },
      { emit: (event) => events.push(event) },
    );
    const { id } = f.sessionSnapshot;
    const queued = randomUUID();
    await f.runtime.send(id, user("first"), randomUUID());
    await entered.promise;
    const first = f.runtime.get(id).turnId!;
    try {
      await f.runtime.submitRunInput(id, first, user("next"), queued, "next-turn");
      if (outcome === "cancelled") {
        const stopped = f.runtime.stop(id);
        release.resolve();
        await stopped;
      }
    } finally {
      release.resolve();
    }
    await expect.poll(() => f.runtime.journal.loadProjection(id).view.deliveries[queued]?.outcome).toBe("handled");
    expect(f.runtime.journal.loadProjection(id).view.turns[first]?.outcome).toBe(outcome);
    expect(calls).toBe(2);
    const announced = events.filter((event) => event.type === "session-changed");
    expect(announced).toEqual([{ type: "session-changed", sessionId: id }]);
    const firstEnd = events.findIndex((event) => event.type === "stream" && event.chunk === null);
    expect(firstEnd).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(announced[0]!)).toBeGreaterThan(firstEnd);
  });

  it("redirects a model before its first reply without waiting for the old provider", async () => {
    const entered = gate();
    const release = gate();
    const requests: ModelCallInput[] = [];
    let originalSignal: AbortSignal | undefined;
    const f = await fixture(async (request, signal) => {
      requests.push(request);
      if (requests.length === 1) {
        originalSignal = signal;
        entered.resolve();
        await Promise.race([
          release.promise,
          new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      }
      return reply(text());
    });
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("draft"), randomUUID());
    await entered.promise;
    const turnId = f.runtime.get(id).turnId!;
    try {
      await f.runtime.submitRunInput(id, turnId, user("change the draft"), randomUUID(), "follow-up");
      await expect.poll(() => f.runtime.get(id).status).toBe("idle");
      expect(originalSignal?.aborted).toBe(true);
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1]?.options.prompt)).toContain("change the draft");
      expect(f.runtime.get(id).turnId).toBe(turnId);
    } finally {
      release.resolve();
    }
  });

  it("steers before output after an earlier step published text and loaded a skill", async () => {
    const entered = gate();
    const release = gate();
    const requests: ModelCallInput[] = [];
    let pendingSignal: AbortSignal | undefined;
    const f = await fixture(async (request, signal) => {
      requests.push(request);
      if (requests.length === 1) return pluginRequest("doubaowork-i18n@builtin");
      if (requests.length === 2) return reply([...text("准备巡检"), inspectionSkillCall()]);
      if (requests.length === 3) {
        pendingSignal = signal;
        entered.resolve();
        await release.promise;
      }
      return reply(text());
    });
    const { id } = f.sessionSnapshot;
    const original = "完整巡检并写简报";
    const correction = "停止巡检，只用现有证据写简报";
    await f.runtime.send(id, user(original), randomUUID());
    await entered.promise;
    const turnId = f.runtime.get(id).turnId!;
    try {
      await f.runtime.submitRunInput(id, turnId, user(correction), randomUUID(), "follow-up");
      await vi.waitFor(() => expect(pendingSignal?.aborted).toBe(true));
    } finally {
      release.resolve();
    }
    expect(await done(f.runtime, id)).toMatchObject({ status: "idle", turnId });
    expect(requests).toHaveLength(4);
    const { prompt } = requests[3]!.options;
    const relevant = prompt.filter((message) =>
      [original, "<loaded_skill", correction].some((part) => JSON.stringify(message.content).includes(part)),
    );
    expect(relevant.map((message) => message.role)).toEqual(["user", "tool", "user"]);
    expect(JSON.stringify(relevant[0])).toContain(original);
    expect(JSON.stringify(relevant[2])).toContain(correction);
  });

  it("keeps the streaming reply when a follow-up arrives after its first text", async () => {
    const output = gate();
    const release = gate();
    const requests: ModelCallInput[] = [];
    let originalSignal: AbortSignal | undefined;
    const f = await fixture(
      async (request, signal) => {
        requests.push(request);
        if (requests.length > 1) return reply(text());
        originalSignal = signal;
        return new ReadableStream<LanguageModelV4StreamPart>({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "first" });
            controller.enqueue({ type: "text-delta", id: "first", delta: "first reply" });
            await release.promise;
            controller.enqueue({ type: "text-end", id: "first" });
            controller.enqueue(finish);
            controller.close();
          },
        });
      },
      {
        emit(event) {
          if (event.type === "stream" && event.chunk?.type === "text-delta") output.resolve();
        },
      },
    );
    const { id } = f.sessionSnapshot;
    await f.runtime.send(id, user("first"), randomUUID());
    await output.promise;
    try {
      await f.runtime.submitRunInput(id, f.runtime.get(id).turnId!, user("follow-up"), randomUUID(), "follow-up");
      expect(originalSignal?.aborted).toBe(false);
    } finally {
      release.resolve();
    }
    expect((await done(f.runtime, id)).status).toBe("idle");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.options.prompt)).toContain("first reply");
  });

  it("claims a queued next-turn as a fresh physical attempt after the current Turn settles", async () => {
    const requests: ModelCallInput[] = [];
    const f = await fixture(async (request) => {
      requests.push(request);
      return reply(
        requests.length === 1
          ? [
              {
                type: "tool-call",
                toolCallId: "pause-before-next-turn",
                toolName: "bash",
                input: JSON.stringify({ command: "sleep 0.2" }),
              },
            ]
          : text(),
      );
    });
    await f.runtime.send(f.sessionSnapshot.id, user("finish the first task"), randomUUID());
    await expect.poll(() => requests.length).toBe(1);
    const firstTurnId = f.runtime.get(f.sessionSnapshot.id).turnId!;
    const queuedId = randomUUID();
    await expect(
      f.runtime.submitRunInput(
        f.sessionSnapshot.id,
        firstTurnId,
        user("start the queued task only after the first answer"),
        queuedId,
        "next-turn",
      ),
    ).resolves.toEqual({ admission: "accepted", turnId: firstTurnId });

    await expect.poll(() => requests.length, { timeout: 8000 }).toBe(3);
    await expect.poll(() => f.runtime.get(f.sessionSnapshot.id).status, { timeout: 8000 }).toBe("idle");
    const completed = f.runtime.get(f.sessionSnapshot.id);
    expect(completed.turnId).not.toBe(firstTurnId);
    expect(completed.pendingInputs).toEqual([]);
    expect(completed.messages.filter((message) => message.role === "user")).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.options.prompt)).not.toContain("start the queued task");
    expect(JSON.stringify(requests[2]?.options.prompt)).toContain("start the queued task only after the first answer");
  });

  it("publishes a parked cancellation through the reconnected segment before EOF", async () => {
    const streams: Extract<LocalEvent, { type: "stream" }>[] = [];
    const f = await fixture(reviewedBashCall(), {
      emit(event) {
        if (event.type === "stream") streams.push(event);
      },
    });
    const id = f.sessionSnapshot.id;
    await f.runtime.send(id, user("clean up"), randomUUID());
    expect((await done(f.runtime, id)).status).toBe("waiting");
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const runtime = new LocalSessionManager(f.options);
    runtimes.push(runtime);
    const stream = runtime.openStream(id);
    expect(stream.segment).not.toBeNull();
    expect(runtime.openStream(id).segment).toEqual(stream.segment);
    streams.length = 0;
    await runtime.stop(id);
    const types = streams.map((frame) => frame.chunk?.type ?? "eof");
    expect(types.slice(-3)).toEqual(["abort", "finish", "eof"]);
    expect(types.filter((type) => type === "finish")).toHaveLength(1);
    expect(streams.map(({ segmentId, index }) => [segmentId, index])).toEqual(
      streams.map((_, offset) => [stream.segment!.id, stream.segment!.nextIndex + offset]),
    );
    await runtime.stop(id);
    expect(streams.filter((frame) => frame.chunk === null)).toHaveLength(1);
    expect(runtime.openStream(id).segment).toBeNull();
  });

  it.each(["live", "restart"])("steering supersedes a parked approval on the same Turn (%s)", async (mode) => {
    const reviewed = reviewedBashCall();
    const prompts: ModelCallInput[] = [];
    const f = await fixture(async (request, signal) => {
      prompts.push(request);
      return reviewed(request, signal);
    });
    const id = f.sessionSnapshot.id;
    await f.runtime.send(id, user("review the command"), randomUUID());
    const waiting = await done(f.runtime, id);
    expect(waiting.status).toBe("waiting");
    const approvalId = pendingApproval(waiting);
    let runtime = f.runtime;
    if (mode !== "live") {
      await runtime.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.now() + 86_400_000));
      onTestFinished(() => {
        vi.useRealTimers();
      });
      runtime = new LocalSessionManager(f.options);
      runtimes.push(runtime);
    }
    const supplementId = randomUUID();
    await runtime.submitRunInput(
      id,
      waiting.turnId!,
      user("skip that command and explain the new detail"),
      supplementId,
      "follow-up",
    );
    await expect.poll(() => runtime.get(id).status, { timeout: 8000 }).toBe("idle");
    const completed = runtime.get(id);
    expect(completed.turnId).toBe(waiting.turnId);
    expect(
      completed.interactionBindings.some(
        (binding) => binding.interactionId === approvalId && binding.status === "open",
      ),
    ).toBe(false);
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]!.options.prompt)).toContain("skip that command and explain the new detail");
    expect(completed.messages.flatMap((m) => m.parts).filter((part) => part.type === "steering-message")).toMatchObject(
      [{ id: supplementId }],
    );
    expect(completed.pendingInputs).toEqual([]);
  });

  it("stops a pending inference and reopens interrupted history without replaying tools", async () => {
    const f = await fixture(
      async (_request, signal) =>
        new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
          },
        }),
    );
    await f.runtime.send(f.sessionSnapshot.id, user("wait"), randomUUID());
    await expect.poll(() => f.runtime.openStream(f.sessionSnapshot.id).segment).not.toBe(null);
    const active = f.runtime.get(f.sessionSnapshot.id);
    const supplementId = randomUUID();
    await f.runtime.submitRunInput(
      f.sessionSnapshot.id,
      active.turnId!,
      user("do not replay me as a new turn"),
      supplementId,
      "follow-up",
    );
    await f.runtime.stop(f.sessionSnapshot.id);
    expect(f.runtime.get(f.sessionSnapshot.id).status).toBe("cancelled");
    const interrupted = f.runtime.get(f.sessionSnapshot.id);
    expect(interrupted.pendingInputs).toContainEqual(
      expect.objectContaining({ id: supplementId, state: "not_delivered", reason: "aborted" }),
    );
    expect(interrupted.messages.filter((message) => message.role === "user")).toHaveLength(1);
    await f.runtime.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const reopened = new LocalSessionManager(f.options);
    runtimes.push(reopened);
    expect(reopened.get(f.sessionSnapshot.id).status).toBe("cancelled");
  });
});

it("binds app cancellation to its session and releases the request id on failure", async () => {
  const pluginId = "cards@demo";
  const callback = {
    pluginId,
    server: "cards",
    tool: "search",
    uri: "ui://cards/search",
    bindings: {},
    digest: "hash",
    fingerprint: "id",
  };
  const signals: AbortSignal[] = [];
  const f = await fixture(vi.fn(), {
    resolvePlugins: (signal) =>
      new Promise((_resolve, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  });
  vi.spyOn(f.runtime.store, "snapshot").mockReturnValue({
    ...f.sessionSnapshot,
    messages: [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "mcp__cards__search",
            toolCallId: "call",
            input: {},
            toolMetadata: { agent: { source: "mcp", pluginId } },
            state: "output-available",
            output: {
              ok: true,
              status: "completed",
              data: { _meta: { mcpAppResource: { uri: callback.uri, callback } } },
            },
          },
        ],
      },
    ],
  });
  const id = f.sessionSnapshot.id;
  const requestId = randomUUID();
  const start = () => f.runtime.callAppTool(id, requestId, "call", "search", {});
  const first = expect(start()).rejects.toThrow("未完成");
  await expect(start()).rejects.toThrow("不可用");
  f.runtime.cancelAppCall("other-session", requestId);
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);
  f.runtime.cancelAppCall(id, requestId);
  await first;
  const next = expect(start()).rejects.toThrow("未完成");
  expect(signals).toHaveLength(2);
  await f.runtime.close();
  runtimes.splice(runtimes.indexOf(f.runtime), 1);
  await next;
  expect(signals[1].aborted).toBe(true);
});

function memoryFixture(call: LocalSessionOptions["call"]) {
  // Keep the real workspace binding; only the Seatbelt probe and file worker are unavailable.
  if (process.platform !== "darwin") {
    const initialize = vi
      .spyOn(LocalSandbox.prototype, "initialize")
      .mockImplementation(async function (this: LocalSandbox) {
        Object.defineProperty(this, "workspace", { value: await bindWorkspaceDirectory(this.options.root) });
      });
    const file = vi.spyOn(LocalSandbox.prototype, "file").mockResolvedValue(null);
    onTestFinished(() => {
      file.mockRestore();
      initialize.mockRestore();
    });
  }
  return fixture(call);
}

it("carries preferences and a directory across sessions, loads only requested topics, and forgets them", async () => {
  const inputs: ModelCallInput[] = [];
  const topic = "发布前检查";
  const textBody = "先运行包测试，再检查生成物差异。";
  const other = "每份周报按周四的数据口径统计。";
  const invoke = (toolName: string, input: Record<string, unknown>) =>
    reply([{ type: "tool-call", toolName, toolCallId: randomUUID(), input: JSON.stringify(input) }]);
  const call: LocalSessionOptions["call"] = async (input) => {
    inputs.push(input);
    switch (inputs.length) {
      case 1:
        return invoke("save_memory", { topic: "personal", text: "偏好中文简报" });
      case 2:
        return invoke("save_memory", { topic, text: textBody });
      case 3:
        return invoke("save_memory", { topic: "周报口径", text: other });
      case 5:
        return invoke("read_memory", { topic });
      case 6:
        return invoke("remove_memory", { topic, index: 0, text: textBody });
      default:
        return reply(text());
    }
  };
  const {
    runtime,
    sessionSnapshot: { id, workspace },
  } = await memoryFixture(call);
  const run = async (sessionId: string, value: string) => {
    await runtime.send(sessionId, user(value), randomUUID());
    expect((await done(runtime, sessionId)).status).toBe("idle");
  };
  await run(id, "记住我的简报偏好、发布检查流程和周报口径");
  expect(inputs).toHaveLength(4);
  const newSession = async (path = workspace) =>
    (await runtime.create(path, "provider", "medium", "ask-for-approval")).id;
  const reading = await newSession();
  await runtime.send(reading, user("查看并忘记发布前检查"), randomUUID());
  const waiting = await done(runtime, reading);
  expect(waiting.status).toBe("waiting");
  expect(interactionFor(waiting, (binding) => binding.approvalOptions !== undefined).toolCallId).toBeTruthy();
  expect(inputs).toHaveLength(6);
  await submitApproval(runtime, reading, true);
  expect((await done(runtime, reading)).status).toBe("idle");
  const admitted = JSON.stringify(inputs[4]?.options.prompt);
  expect(admitted).toContain("偏好中文简报");
  expect(admitted).toContain(topic);
  expect(admitted).toContain("周报口径");
  expect(admitted).not.toContain(textBody);
  expect(admitted).not.toContain(other);
  expect(JSON.stringify(inputs[5]?.options.prompt)).toContain(textBody);
  expect(JSON.stringify(inputs[5]?.options.prompt)).toContain("memory_reuse");
  expect(JSON.stringify(inputs[5]?.options.prompt)).not.toContain(other);
  await run(await newSession(), "报告");
  expect(JSON.stringify(inputs[7]?.options.prompt)).not.toContain(topic);
  expect(JSON.stringify(inputs[7]?.options.prompt)).toContain("周报口径");
  const different = join(workspace, "other");
  await mkdir(different);
  await run(await newSession(different), "报告");
  expect(JSON.stringify(inputs[8]?.options.prompt)).not.toContain("偏好中文简报");
  expect(JSON.stringify(inputs[8]?.options.prompt)).not.toContain("周报口径");
});

it("reminds the model during discovery without inventing a user request or another model step", async () => {
  const requests: ModelCallInput[] = [];
  const {
    runtime,
    sessionSnapshot: { id },
  } = await memoryFixture(async (input) => {
    requests.push(input);
    if (requests.length < 3)
      return reply([
        {
          type: "tool-call",
          toolName: "web_search",
          toolCallId: randomUUID(),
          input: JSON.stringify({ query: "workflow " + requests.length }),
        },
      ]);
    if (requests.length === 3)
      return reply([
        {
          type: "tool-call",
          toolName: "read_memory",
          toolCallId: randomUUID(),
          input: JSON.stringify({ topic: "releases" }),
        },
      ]);
    if (requests.length === 4)
      return reply([
        {
          type: "tool-call",
          toolName: "save_memory",
          toolCallId: randomUUID(),
          input: JSON.stringify({ topic: "releases", text: "Compare changes against the signed release tag." }),
        },
      ]);
    return reply(text());
  });
  await runtime.send(id, user("查清发布检查的顺序"), randomUUID());
  const completed = await done(runtime, id);
  expect(completed.status).toBe("idle");
  expect(requests.map((r) => JSON.stringify(r.options.prompt).includes("memory_review"))).toEqual([
    false,
    false,
    true,
    true,
    false,
  ]);
  expect(JSON.stringify(completed.messages)).not.toContain("memory_review");
});

it("limits reuse guidance to verified method reads and stops after a failed step", async () => {
  const reuse: boolean[] = [];
  const topic = "项目核对";
  const calls = [
    ["save_memory", { topic: "personal", text: "中文答复" }],
    ["save_memory", { topic, text: "先核对项目清单。" }],
    null,
    ["read_memory", { topic: "personal" }],
    ["read_memory", { topic }],
    ["read_file", { path: "missing-manifest.md" }],
    ["read_memory", { topic }],
  ] as const;
  const {
    runtime,
    sessionSnapshot: { id },
  } = await memoryFixture(async (request) => {
    const next = calls[reuse.length];
    reuse.push(JSON.stringify(request.options.prompt).includes("memory_reuse"));
    if (!next) return reply(text());
    const [toolName, input] = next;
    return reply([{ type: "tool-call", toolName, toolCallId: randomUUID(), input: JSON.stringify(input) }]);
  });
  for (const message of ["记住简报偏好和项目核对方法", "核对偏好和项目清单"]) {
    await runtime.send(id, user(message), randomUUID());
    expect((await done(runtime, id)).status).toBe("idle");
  }
  expect(reuse).toEqual([false, false, false, false, false, true, false, true]);
});
