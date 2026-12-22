import assert from "node:assert/strict";

import { AGENT_BROWSER_SANDBOX_VERSION } from "@agent-browser/sandbox";
import packages from "@repo/agent-plugins/package";
import { testWorkflow } from "@repo/runtime-core/testing";

import { definePlugin } from "../../../src/extension.js";
import { browserExtension, type BrowserSandbox } from "../index.js";
const boundary = { nonce: "0123456789abcdef0123456789abcdef", origin: "https://example.com" };
const target = { url: "https://example.com/" };
// Drive the official process client. One fixture is one isolated guest.
export function browserFixture(version = AGENT_BROWSER_SANDBOX_VERSION, headed = false, cdpEndpoint?: string) {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const statusTexts: string[] = [];
  const attributeValues: (string | null)[] = [];
  const snapshots: unknown[] = [];
  const faults: ("eof" | "initialize-eof" | { code: number; message: string })[] = [];
  const isolated: boolean[] = [];
  const chrome = { denied: true, disconnected: false };
  let stops = 0;
  const waiting = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const reply = (name: string, args: Record<string, unknown>): unknown => {
    if (cdpEndpoint) {
      const tab = { ...target, type: "page", tabId: "t1", targetId: "target", active: true, title: "Example" };
      if (name === "agent_browser_tab_list" && chrome.denied)
        return { isError: true, content: [{ type: "text", text: "Connection refused " + cdpEndpoint }] };
      if (name === "agent_browser_tab_list")
        return { structuredContent: { response: { data: { tabs: [tab] }, _boundary: boundary } } };
      if (name === "agent_browser_connect")
        return { structuredContent: { response: { data: { reused: true }, _boundary: boundary } } };
      if (name === "agent_browser_tab_switch")
        return { structuredContent: { response: { data: tab, _boundary: boundary } } };
    }
    if (name === "agent_browser_batch") {
      const commands = args.commands as string[][];
      if (commands.some((args) => args[2] === "#blocked")) waiting.resolve();
      const response = commands.map(([, field, selector], index) => {
        const success = selector !== "@e404";
        const value = {
          count: selector === ".duplicate" ? 2 : 1,
          box: { x: 1, y: 2, width: 10, height: 14 },
          styles: { "text-overflow": "ellipsis", width: "10px", "background-image": "private" },
          attr: { value: selector === "#styled" ? "outline:solid" : null },
          enabled: selector !== "#blocked",
          visible: true,
          value: "example draft",
          checked: false,
          text: field === "text" && selector === "#status" ? statusTexts.shift() : "Example",
        }[field];
        const result = field === "box" || field === "attr" ? value : { [field]: value };
        return {
          index,
          success,
          result: success ? { ...(result as object), lifecycle: { endpoint: "private" } } : null,
        };
      });
      return { structuredContent: { response } };
    }
    if (name === "agent_browser_click" && args.selector === "#unknown")
      return { isError: true, content: [{ type: "text", text: "unknown delivery" }] };
    if (name === "agent_browser_open" && args.url === target.url + "settings" && args.observe) {
      const snapshot = { tree: 'button "Settings" [ref=e12]', refs: { e12: { role: "button", name: "Settings" } } };
      return {
        structuredContent: { response: { data: { title: "Example", observation: { snapshot } }, _boundary: boundary } },
      };
    }
    if (name === "agent_browser_get_attr") {
      const value = attributeValues.shift() ?? null;
      return { structuredContent: { response: { data: { value }, _boundary: boundary } } };
    }
    if (name === "agent_browser_snapshot" && args.selector === "#many") {
      const refs = Object.fromEntries(
        Array.from({ length: 43 }, (_, i) => ["e" + i, { role: "button", name: "Save" }]),
      );
      return { structuredContent: { response: { data: { snapshot: "Static labels", refs }, _boundary: boundary } } };
    }
    if (name === "agent_browser_dialog_status") {
      const data = { hasDialog: true, type: "confirm", message: "Remove QA?", defaultPrompt: "private" };
      return { structuredContent: { response: { data, _boundary: boundary } } };
    }
    if (name === "agent_browser_dialog_accept" || name === "agent_browser_dialog_dismiss") {
      const data = { handled: true, accepted: name === "agent_browser_dialog_accept" };
      return { structuredContent: { response: { data, _boundary: boundary } } };
    }
    if (name === "agent_browser_snapshot" && args.selector === "#changing") {
      const first = calls.filter((c) => c.name === name).length === 1;
      return {
        structuredContent: {
          response: {
            data: {
              origin: first ? target.url : target.url + "other",
              snapshot: "Page",
              refs: { [first ? "e404" : "e1"]: { role: "button", name: "Save" } },
            },
            _boundary: boundary,
          },
        },
      };
    }
    if (name === "agent_browser_snapshot" && snapshots.length) {
      const snapshot = snapshots.shift() as { refs?: unknown };
      return {
        structuredContent: { response: { data: { snapshot, refs: snapshot.refs ?? {} }, _boundary: boundary } },
      };
    }
    if (name === "agent_browser_snapshot")
      return {
        structuredContent: {
          response: {
            data: { title: "Example", snapshot: "Example", refs: { e1: { name: "Save", role: "button" } } },
            _boundary: boundary,
          },
        },
      };
    if (name === "agent_browser_wait_for_selector" && args.selector === "#missing")
      return { isError: true, content: [{ type: "text", text: "Selector timeout" }] };
    if (name === "agent_browser_get_box" && args.selector === "[role=dialog]")
      return { isError: true, content: [{ type: "text", text: "Untrusted page error" }] };
    if (name === "agent_browser_wait_ms" || args.selector === "#loading") {
      waiting.resolve();
      return;
    }
    const data = name === "agent_browser_screenshot" ? { path: "/tmp/capture.png" } : { title: "Example" };
    return {
      structuredContent: { response: { data, _boundary: name === "agent_browser_get_title" ? undefined : boundary } },
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    };
  };
  let starts = 0;
  let releases = 0;
  const published: string[] = [];
  const sandbox: BrowserSandbox = {
    async publishScreenshot({ filename, bytes, toolCallId }, signal) {
      signal.throwIfAborted();
      assert.equal(toolCallId, "fixture-call");
      assert.equal(Buffer.from(bytes).toString("base64"), "iVBORw0KGgo=");
      published.push(filename);
      return { workspace_path: filename };
    },
    headed,
    async start(_signal, options) {
      starts++;
      isolated.push(!!options?.isolated);
      const stopped = Promise.withResolvers<{ exitCode: number }>();
      let out!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          out = controller;
        },
      });
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        stops++;
        out.close();
        stopped.resolve({ exitCode: 0 });
      };
      return {
        cdpEndpoint: options?.isolated ? undefined : cdpEndpoint,
        get disconnected() {
          return chrome.disconnected;
        },
        stdout,
        wait: () => stopped.promise,
        kill: async () => end(),
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            const request = JSON.parse(new TextDecoder().decode(chunk));
            if (request.method === "notifications/initialized") return;
            if (request.method === "tools/call") calls.push(request.params);
            if (faults.length && (request.method === "tools/call" || faults[0] === "initialize-eof")) {
              const error = faults.shift();
              if (typeof error === "string") return end();
              out.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, error }) + "\n"));
              return;
            }
            const result =
              request.method === "initialize"
                ? { serverInfo: { name: "agent-browser", version } }
                : reply(request.params.name, request.params.arguments);
            if (result)
              out.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"));
          },
          close: end,
        }),
      };
    },
    async uploadFiles() {
      throw new Error("unavailable");
    },
    async dispose() {
      releases++;
    },
  };
  return {
    sandbox,
    published,
    statusTexts,
    attributeValues,
    snapshots,
    calls,
    isolated,
    chrome,
    faults,
    waiting,
    lifetime,
    starts: () => starts,
    stops: () => stops,
    releases: () => releases,
  };
}

export async function fixture(...args: Parameters<typeof browserFixture>) {
  const f = browserFixture(...args);
  const resources = new AsyncDisposableStack();
  const session = browserExtension.activate(f.sandbox, resources, f.lifetime.signal);
  const tools = Object.fromEntries(
    browserExtension.tools
      .filter((tool) => !("codeMode" in tool && tool.codeMode === "only"))
      .map((tool) => [tool.name, tool]),
  );
  const call = async (name: string, input: Record<string, unknown> = {}) =>
    tools[name]!.execute(input, session, f.lifetime.signal, { toolCallId: "fixture-call" });
  return { ...f, resources, tools, call };
}

/** Exercise the bundled plugin through the same tool contracts as a live browser. */
const browser = definePlugin(packages.readBuiltin("browser"), browserExtension);

export function browserCalls(sandbox: BrowserSandbox, resources: AsyncDisposableStack, signal: AbortSignal) {
  const { manifests } = browser.mount(() => sandbox).bind(resources, signal);
  const workflow = testWorkflow(manifests);
  async function call(name: string, args: Record<string, unknown> = {}, reportProgress?: (value: unknown) => void) {
    const tool = name === workflow.name ? workflow.tool : manifests.find((m) => m.name === "browser__" + name)?.tool;
    assert.ok(tool?.execute);
    const input = args;
    const options = {
      toolCallId: crypto.randomUUID(),
      messages: [],
      context: undefined,
      abortSignal: signal,
      reportProgress,
    };
    const output = (await tool.execute(input as never, options)) as {
      status: string;
      data: Record<string, unknown>;
      error?: { message: string };
    };
    if (output.status !== "completed") throw new Error(output.error?.message ?? "Call failed");
    return output.data;
  }
  return { call, workflow, manifests };
}
