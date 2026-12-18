import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createMCPClient, mcpAppClientCapabilities, type MCPClient, type MCPTransport } from "@ai-sdk/mcp";
import type { JSONSchema7 } from "@ai-sdk/provider";

import { toolPolicyFromMetadata, manifestsToTools } from "../tools/core/manifest.js";
import { findAppCallback } from "./app-call.js";
import { loadMcpServer } from "./mcp.js";
import type { AgentPluginContext, AgentPluginManifest, PluginRuntimeEvent } from "./types.js";

const context: AgentPluginContext = {};

const inputSchema = {
  type: "object" as const,
  properties: { query: { type: "string" as const } },
  required: ["query"],
};

const manifest: AgentPluginManifest = {
  schemaVersion: 1,
  id: "knowledge@platform",
  version: "1.0.0",
  digest: `sha256:${"a".repeat(64)}`,
  displayName: "Knowledge",
  description: "Private knowledge search.",
  source: "system",
  trust: "system",
  mcpServers: [
    {
      name: "knowledge",
      url: "http://knowledge.internal/mcp",
      tools: [
        {
          name: "search",
          description: "Search private documents.",
          inputSchema,
          policy: {
            capability: "search",
            effect: "read",
            trust: "private-untrusted",
            execution: "inline",
            sourceProjection: {
              kind: "document-results",
              resolver: "knowledge-document",
            },
          },
          planning: { summary: "Search private documents." },
        },
      ],
    },
  ],
};

function fakeClient(input: { schema?: JSONSchema7; closes: () => void; calls: (value: unknown) => void }): MCPClient {
  return {
    serverInfo: { name: "knowledge", version: "1.0.0" },
    initializeResult: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "knowledge", version: "1.0.0" },
    },
    instructions: undefined,
    listTools: async () => ({
      tools: [
        {
          name: "search",
          description: "Live description is not authoritative.",
          inputSchema: input.schema ?? inputSchema,
        },
      ],
    }),
    callTool: async (request: unknown) => {
      input.calls(request);
      return { content: [{ type: "text", text: "found" }] };
    },
    close: async () => input.closes(),
  } as unknown as MCPClient;
}

function resolved() {
  return {
    plugin: manifest,
    activation: { pluginId: manifest.id },
    server: manifest.mcpServers[0]!,
    grant: {
      pluginId: manifest.id,
      serverName: "knowledge",
      headers: { Authorization: "Bearer opaque" },
    },
  };
}

test("MCP registration binds release and selection without storing grants", async (t) => {
  const registration = (project: string, digest = manifest.digest, token = "opaque") => {
    const setup = resolved();
    const loaded = loadMcpServer(
      {
        ...setup,
        activation: { ...setup.activation, bindings: { project } },
        plugin: { ...manifest, digest },
        grant: { ...setup.grant, headers: { Authorization: token } },
      },
      context,
    );
    t.after(() => loaded.dispose?.());
    const tool = loaded.manifests[0]!;
    assert.ok(tool.tool);
    const key = tool.policy.mcpApprovalKey;
    assert.ok(key);
    assert.equal(JSON.stringify(tool.tool.metadata).includes(token), false);
    assert.deepEqual(toolPolicyFromMetadata(tool.tool.metadata)?.mcpApprovalKey, key);
    return key.digest;
  };
  const first = registration("A");
  assert.equal(first, registration("A", manifest.digest, "rotated"));
  assert.notEqual(first, registration("B"));
  assert.notEqual(first, registration("A", "sha256:" + "b".repeat(64)));
});

test("a local transport is opened once on demand, shared by calls and released by its Turn", async (t) => {
  const read = manifest.mcpServers[0]!.tools[0]!;
  const open = { ...read, name: "open", policy: { ...read.policy, effect: "unknown" as const } };
  const server = { ...manifest.mcpServers[0]!, url: "stdio:knowledge", tools: [open, read] };
  const local = {
    ...resolved(),
    server,
    plugin: { ...manifest, source: "local" as const, trust: "unverified" as const, mcpServers: [server] },
  };
  const transport: MCPTransport = { async start() {}, async send() {}, async close() {} };
  let checked = 0,
    starts = 0,
    closes = 0;
  const loaded = loadMcpServer(
    local,
    context,
    {
      localMcp: {
        approvalNotice: "Allow this action and inline reads in this turn?",
        acquire: async (id, name, connect) => {
          assert.equal(id, local.plugin.id);
          assert.equal(name, server.name);
          starts++;
          const client = await connect(transport);
          return {
            client,
            validateRead(name) {
              assert.equal(name, "search");
              checked++;
            },
            release: async () => client.close(),
          };
        },
      },
    },
    {
      createClient: async (config) => {
        assert.equal(config.transport, transport);
        const client = fakeClient({ closes: () => closes++, calls: () => {} });
        client.listTools = async () => ({ tools: server.tools.map(({ name }) => ({ name, inputSchema })) });
        const call = client.callTool;
        client.callTool = async (request) =>
          request.arguments?.query === "rejected"
            ? { isError: true, content: [{ type: "text", text: "access denied" }] }
            : call(request);
        return client;
      },
    },
  );
  t.after(() => loaded.dispose?.());
  assert.equal(starts, 0);
  assert.equal(loaded.manifests[0]!.policy.mcpApprovalKey?.notice, "Allow this action and inline reads in this turn?");
  const tool = loaded.manifests[0]!.tool as { execute(input: unknown, options: object): Promise<{ status: string }> };
  const observe = loaded.manifests[1]!.tool as typeof tool;
  assert.equal((await observe.execute({ query: "before access" }, {})).status, "failed");
  assert.equal(starts, 0);
  assert.equal((await tool.execute({ query: "rejected" }, {})).status, "failed");
  assert.equal((await observe.execute({ query: "after rejection" }, {})).status, "failed");
  assert.equal(checked, 0);
  const results = await Promise.all([tool.execute({ query: "one" }, {}), tool.execute({ query: "two" }, {})]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["completed", "completed"],
  );
  assert.equal(starts, 1);
  assert.equal((await observe.execute({ query: "after opening" }, {})).status, "completed");
  assert.equal(checked, 1);
  await loaded.dispose?.();
  await loaded.dispose?.();
  assert.equal(closes, 1);
  const missing = loadMcpServer(
    local,
    context,
    {},
    { createClient: async () => assert.fail("unexpected HTTP connection") },
  );
  t.after(() => missing.dispose?.());
  const denied = missing.manifests[0]!.tool as typeof tool;
  assert.equal((await denied.execute({ query: "no host" }, {})).status, "failed");
});

test("a lazy MCP client cannot connect or execute with an expired grant", async (t) => {
  let connections = 0;
  let calls = 0;
  for (const duringConnect of [false, true]) {
    const current = resolved();
    const grant = { ...current.grant, expiresAt: duringConnect ? "2099-01-01" : "2000-01-01" };
    const loaded = loadMcpServer(
      { ...current, grant },
      context,
      {},
      {
        createClient: async () => {
          connections++;
          grant.expiresAt = "2000-01-01";
          return fakeClient({ closes: () => {}, calls: () => calls++ });
        },
      },
    );
    t.after(() => loaded.dispose?.());
    const tool = loaded.manifests[0]!.tool as {
      execute(input: unknown, options: object): Promise<{ status: string; error?: { message: string } }>;
    };
    const result = await tool.execute({ query: "runtime" }, {});
    assert.equal(result.status, "failed");
    assert.match(result.error!.message, /grant expired/);
  }
  assert.equal(connections, 1);
  assert.equal(calls, 0);
});

void test("the MCP manifest executes its resolved search through the lazy connection", async (t) => {
  let connects = 0;
  let closes = 0;
  const calls: unknown[] = [];
  const events: PluginRuntimeEvent[] = [];
  let transport: Parameters<typeof createMCPClient>[0]["transport"] | undefined;
  const loaded = loadMcpServer(
    resolved(),
    context,
    {
      observe: (event) => {
        events.push(event);
      },
    },
    {
      createClient: (async (config: Parameters<typeof createMCPClient>[0]) => {
        assert.equal(config.clientName, "comer");
        connects += 1;
        transport = config.transport;
        return fakeClient({ closes: () => closes++, calls: (value) => calls.push(value) });
      }) as unknown as typeof createMCPClient,
    },
  );
  assert.equal(connects, 0);
  const manifestTool = loaded.manifests[0]!;
  assert.equal(manifestTool.policy.pluginId, "knowledge@platform");
  assert.deepEqual(manifestTool.policy.sourceProjection, {
    kind: "document-results",
    resolver: "knowledge-document",
  });
  t.after(() => loaded.dispose?.());
  const definition = manifestsToTools([manifestTool])[manifestTool.name]!;
  assert.ok(definition.execute);
  const result = await definition.execute(
    { query: "runtime" },
    { toolCallId: "search", messages: [], context: undefined },
  );
  assert.equal(connects, 1);
  assert.equal((transport as { fetch?: unknown } | undefined)?.fetch, undefined);
  assert.equal(calls.length, 1);
  const call = calls[0] as { options: { signal: AbortSignal } };
  assert.equal(call.options.signal.aborted, false);
  assert.deepEqual(calls[0], {
    name: "search",
    arguments: { query: "runtime" },
    options: { signal: call.options.signal },
  });
  assert.deepEqual(result, {
    ok: true,
    status: "completed",
    data: { content: [{ type: "text", text: "found" }] },
  });
  assert.deepEqual(
    events.map((event) => (event.type === "mcp-connection" ? event.status : event.type)),
    ["connecting", "mcp-inventory", "connected"],
  );
  await loaded.dispose?.();
  await loaded.dispose?.();
  assert.equal(closes, 1);
  const lastEvent = events.at(-1);
  assert.equal(lastEvent?.type, "mcp-connection");
  assert.equal(lastEvent?.type === "mcp-connection" && lastEvent.status, "closed");
});

test(
  "MCP progress stays with its own call, closes on cancellation and leaves the connection reusable",
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers<void>();
    const progress: unknown[] = [];
    let previousToken: number | undefined;
    const cancelled = Promise.withResolvers<void>();
    const methods: string[] = [];
    const loaded = loadMcpServer(
      resolved(),
      context,
      {},
      {
        async createClient(config) {
          const { transport } = config;
          assert.ok("type" in transport && transport.type === "http");
          return createMCPClient({
            ...config,
            experimental_events: undefined,
            transport: {
              ...transport,
              async fetch(_url, init) {
                if (init?.method === "GET") return new Response(null, { status: 405 });
                const { id, method, params } = JSON.parse(String(init?.body));
                methods.push(method);
                const reply = (result: object) =>
                  Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
                if (method === "server/discover")
                  return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
                if (method === "tools/list") return reply({ tools: [{ name: "search", inputSchema }] });
                assert.equal(method, "tools/call");
                const token = params._meta.progressToken;
                assert.equal(token, id);
                const event = (data: object) =>
                  new TextEncoder().encode(
                    "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n\n",
                  );
                const update = (progressToken: number) =>
                  event({
                    method: "notifications/progress",
                    params: {
                      progressToken,
                      progress: 1,
                      total: 2,
                      message: "reading",
                      _meta: { private: "hidden" },
                      extra: "hidden",
                    },
                  });
                const next = params.arguments.query === "next";
                const stream = new ReadableStream<Uint8Array>(
                  {
                    start(controller) {
                      if (previousToken !== undefined) controller.enqueue(update(previousToken));
                      previousToken = token;
                      controller.enqueue(update(token));
                      if (next) {
                        controller.enqueue(
                          event({ id, result: { resultType: "complete", content: [{ type: "text", text: "found" }] } }),
                        );
                        controller.close();
                      }
                    },
                    cancel() {
                      cancelled.resolve();
                    },
                  },
                  { highWaterMark: 0 },
                );
                return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
              },
            },
          });
        },
      },
    );
    t.after(() => loaded.dispose?.());
    const tool = manifestsToTools(loaded.manifests)[loaded.manifests[0]!.name]!;
    assert.ok(tool.execute);
    const abort = new AbortController();
    const options = (toolCallId: string) => ({
      toolCallId,
      messages: [],
      context: undefined,
      reportProgress(value: unknown) {
        progress.push([toolCallId, value]);
        started.resolve();
      },
    });
    const first = tool.execute({ query: "pending" }, { ...options("first"), abortSignal: abort.signal });
    await Promise.race([
      started.promise,
      Promise.resolve(first).then(() => assert.fail("MCP read ended before opening SSE")),
    ]);
    abort.abort();
    await assert.rejects(
      Promise.resolve(first),
      (error) => error instanceof Error && error.cause === abort.signal.reason,
    );
    await cancelled.promise;
    const next = await tool.execute({ query: "next" }, options("next"));
    assert.deepEqual(
      progress,
      ["first", "next"].map((id) => [id, { progress: 1, total: 2, message: "reading" }]),
    );
    assert.partialDeepStrictEqual(next, {
      ok: true,
      status: "completed",
      data: { content: [{ type: "text", text: "found" }] },
    });
    assert.deepEqual(methods, ["server/discover", "tools/list", "tools/call", "tools/call"]);
  },
);

test("external MCP connections use an SSRF-guarded HTTP transport", async () => {
  const externalManifest: AgentPluginManifest = {
    ...manifest,
    id: "external@market",
    source: "external-mcp",
    trust: "verified",
    mcpServers: manifest.mcpServers.map((server) => ({ ...server })),
  };
  let transport: Parameters<typeof createMCPClient>[0]["transport"] | undefined;
  const loaded = loadMcpServer(
    {
      plugin: externalManifest,
      activation: { pluginId: externalManifest.id },
      server: externalManifest.mcpServers[0]!,
      grant: { pluginId: externalManifest.id, serverName: "knowledge", headers: {} },
    },
    context,
    {},
    {
      createClient: async (config) => {
        transport = config.transport;
        return fakeClient({ closes: () => {}, calls: () => {} });
      },
    },
  );
  try {
    const tool = loaded.manifests[0]!.tool as { execute(input: unknown, options: object): Promise<unknown> };
    await tool.execute({ query: "runtime" }, {});
    assert.equal(typeof (transport as { fetch?: unknown } | undefined)?.fetch, "function");
  } finally {
    await loaded.dispose?.();
  }
});

test("external MCP connections reject loopback before network I/O", async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const externalManifest: AgentPluginManifest = {
      ...manifest,
      id: "loopback@market",
      source: "external-mcp",
      trust: "verified",
      mcpServers: manifest.mcpServers.map((item) => ({ ...item, url: `http://127.0.0.1:${address.port}/mcp` })),
    };
    const loaded = loadMcpServer(
      {
        plugin: externalManifest,
        activation: { pluginId: externalManifest.id },
        server: externalManifest.mcpServers[0]!,
        grant: { pluginId: externalManifest.id, serverName: "knowledge", headers: {} },
      },
      context,
    );
    try {
      const tool = loaded.manifests[0]!.tool as {
        execute(input: unknown, options: object): Promise<{ status: string; error?: { message: string } }>;
      };
      const outcome = await tool.execute({ query: "runtime" }, {});
      assert.equal(outcome.status, "failed");
      assert.equal(requests, 0);
    } finally {
      await loaded.dispose?.();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
});

test("an MCP tool-level error is a failed tool outcome even when the transport succeeds", async () => {
  const loaded = loadMcpServer(
    resolved(),
    context,
    {},
    {
      createClient: async () => ({
        ...fakeClient({ closes: () => {}, calls: () => {} }),
        callTool: async () => ({ isError: true, content: [{ type: "text" as const, text: "Index unavailable" }] }),
      }),
    },
  );
  const tool = loaded.manifests[0]!.tool as {
    execute(input: unknown, options: object): Promise<{ status: string; error?: { message: string } }>;
    toModelOutput(options: { output: unknown }): { type: string };
  };
  try {
    const outcome = await tool.execute({ query: "runtime" }, {});
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error!.message, /Index unavailable/);
    assert.equal(tool.toModelOutput({ output: outcome }).type, "error-json");
  } finally {
    await loaded.dispose?.();
  }
});

void test("MCP catalog drift fails before the first tool side effect and closes the client", async () => {
  let closes = 0;
  let calls = 0;
  const loaded = loadMcpServer(
    resolved(),
    context,
    {},
    {
      createClient: (async () =>
        fakeClient({
          schema: {
            type: "object",
            properties: { query: { type: "number" } },
            required: ["query"],
          },
          closes: () => closes++,
          calls: () => calls++,
        })) as unknown as typeof createMCPClient,
    },
  );
  const executable = loaded.manifests[0]!.tool as {
    execute(input: unknown, options: { abortSignal?: AbortSignal }): Promise<unknown>;
  };
  const result = await executable.execute({ query: "runtime" }, {});
  assert.equal(calls, 0);
  assert.equal(closes, 1);
  assert.equal((result as { status: string }).status, "failed");
  assert.match((result as { error: { message: string } }).error.message, /schema differs from the installed release/);
});

test("a close failure reaches the owning turn and concurrent disposal closes once", async () => {
  let closes = 0;
  const contribution = loadMcpServer(
    resolved(),
    context,
    {},
    {
      createClient: async () =>
        fakeClient({
          calls: () => {},
          closes: () => {
            closes++;
            throw new Error("disconnect failed");
          },
        }),
    },
  );
  const executable = contribution.manifests[0]!.tool as { execute(input: unknown, options: object): Promise<unknown> };
  await executable.execute({ query: "runtime" }, {});
  const results = await Promise.allSettled([contribution.dispose!(), contribution.dispose!()]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["rejected", "rejected"],
  );
  assert.equal(closes, 1);
});

test("MCP Apps require a structured UI resource declaration", async () => {
  const base = fakeClient({ closes: () => {}, calls: () => {} });
  let reads = 0;
  const loaded = loadMcpServer(
    resolved(),
    context,
    {},
    {
      createClient: async () => ({
        ...base,
        listTools: async () => ({
          tools: [{ name: "search", inputSchema, _meta: { "ui/resourceUri": "ui://knowledge/results" } }],
        }),
        readResource: async () => {
          reads++;
          throw new Error("resource has no UI declaration");
        },
      }),
    },
  );
  try {
    const tool = loaded.manifests[0]!.tool as { execute(input: unknown, options: object): Promise<unknown> };
    await tool.execute({ query: "one" }, {});
    assert.equal(reads, 0);
  } finally {
    await loaded.dispose?.();
  }
});

test("MCP Apps cache verified views within a connection and keep app-only tools out of model inventory", async () => {
  const uri = "ui://knowledge/results";
  let calls = 0;
  let reads = 0;
  let failRead = true;
  let appVisible = true;
  let html = "<main>Knowledge</main>";
  const base = fakeClient({ closes: () => {}, calls: () => {} });
  const client: MCPClient = {
    ...base,
    listTools: async () => ({
      tools: [
        {
          name: "search",
          inputSchema,
          _meta: { ui: { resourceUri: uri, visibility: appVisible ? ["model", "app"] : ["model"] } },
        },
        { name: "expand", inputSchema, _meta: { ui: { visibility: ["app"] } } },
      ],
    }),
    callTool: async () => {
      calls++;
      return { content: [{ type: "text", text: "passage" }], _meta: { mcpAppResource: "forged", local: "host-only" } };
    },
    readResource: async (request) => {
      assert.equal(request.uri, uri);
      reads++;
      if (failRead) throw new Error("view unavailable");
      return { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: html }] };
    },
  };
  const loaded = loadMcpServer(
    resolved(),
    context,
    {},
    {
      createClient: async (config) => {
        assert.deepEqual(config.capabilities, mcpAppClientCapabilities);
        return client;
      },
    },
  );
  assert.equal(loaded.manifests.length, 1);
  const tool = loaded.manifests[0]!.tool as {
    execute(input: unknown, options: object): Promise<{ ok: boolean; data: { _meta: Record<string, unknown> } }>;
    toModelOutput(options: { output: unknown }): unknown;
  };
  try {
    const fallback = await tool.execute({ query: "first" }, {});
    assert.equal(fallback.ok, true);
    assert.deepEqual(fallback.data._meta, { local: "host-only" });
    failRead = false;
    const [result, cached] = await Promise.all(["second", "third"].map((query) => tool.execute({ query }, {})));
    assert.equal(result.ok, true);
    const part = {
      type: "dynamic-tool",
      toolName: "mcp__knowledge__search",
      toolMetadata: { agent: { source: "mcp", pluginId: manifest.id } },
      state: "output-available",
      toolCallId: "call",
      output: result,
    };
    const receipt = findAppCallback([part], "call", "search");
    assert.throws(() => findAppCallback([part, part], "call", "search"));
    assert.throws(() => findAppCallback([part], "call", "expand"));
    assert.throws(() => findAppCallback([{ ...part, state: "input-available" }], "call", "search"));
    assert.throws(() => findAppCallback([{ ...part, toolName: "other" }], "call", "search"));
    assert.deepEqual(result.data._meta.mcpAppResource, {
      callback: receipt,
      uri,
      mimeType: "text/html;profile=mcp-app",
      html: "<main>Knowledge</main>",
      meta: undefined,
    });
    assert.deepEqual(cached.data._meta.mcpAppResource, result.data._meta.mcpAppResource);
    assert.deepEqual(tool.toModelOutput({ output: result }), {
      type: "content",
      value: [{ type: "text", text: "passage" }],
    });
    assert.equal(reads, 2);
    assert.equal(calls, 3);
    await loaded.dispose?.();
    let closed = 0;
    const fresh = () =>
      loadMcpServer(
        resolved(),
        {},
        {},
        {
          createClient: async () => ({
            ...client,
            close: async () => {
              closed++;
            },
          }),
        },
      );
    const again = fresh();
    try {
      assert.ok(await again.callAppTool(receipt, { query: "next" }));
      await assert.rejects(again.callAppTool(receipt, { query: 5 }));
      await assert.rejects(again.callAppTool({ ...receipt, digest: "old" }, { query: "x" }));
      await assert.rejects(again.callAppTool({ ...receipt, bindings: { canvas_id: "other" } }, { query: "x" }));
    } finally {
      await again.dispose?.();
    }
    html = "<main>Changed</main>";
    const changed = fresh();
    try {
      await assert.rejects(changed.callAppTool(receipt, { query: "x" }), /resource changed/);
    } finally {
      await changed.dispose?.();
    }
    appVisible = false;
    const hidden = fresh();
    try {
      await assert.rejects(hidden.callAppTool(receipt, { query: "x" }), /unavailable/);
    } finally {
      await hidden.dispose?.();
    }
    assert.equal(closed, 3);
    assert.equal(calls, 4);
  } finally {
    await loaded.dispose?.();
  }
});
