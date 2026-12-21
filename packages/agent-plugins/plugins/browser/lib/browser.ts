import {
  AGENT_BROWSER_SANDBOX_VERSION,
  AgentBrowserMcpError,
  connectAgentBrowserMcp,
  type AgentBrowserMcpClient,
  type AgentBrowserMcpProcess,
} from "@agent-browser/sandbox";
import { PluginUnavailableError } from "@repo/runtime-core";
import { z } from "zod";

import { BrowserUnavailableError, lostConnection } from "./errors.js";
import { screenshotImage, type ScreenshotPublication } from "./screenshot.js";
import { openSessionPage, SharedTabs, webPage } from "./tabs.js";

export interface BrowserTabEvents {
  opened(opener: string, target: string): void;
  navigated(target: string): void;
  closed(target: string): void;
}

export interface BrowserProcess extends AgentBrowserMcpProcess {
  /** Supplied only by a host already configured to attach to this browser. */
  readonly cdpEndpoint?: string;
  readonly disconnected?: boolean;
  /** Closing the control stream releases this turn's lease on the sandbox-owned browser. */
  readonly sessionBrowser?: boolean;
  observeTabs?(listener: BrowserTabEvents): void;
  kill(): Promise<void>;
}

/** The process, files and authenticated session belong to the execution sandbox. */
export interface BrowserSandbox {
  readonly headed?: boolean;
  start(signal: AbortSignal, options?: { isolated: boolean }): Promise<BrowserProcess>;
  publishScreenshot(input: ScreenshotPublication, signal: AbortSignal): Promise<{ workspace_path: string }>;
  uploadFiles(files: string[], signal: AbortSignal): Promise<string[]>;
  dispose?(): Promise<void>;
}

export interface BrowserToolContext {
  sandbox: BrowserSandbox;
  abortSignal: AbortSignal;
  demonstrate?: boolean;
  located?: { ref: string; origin: string; input: Record<string, unknown> };
  ready?(): void;
  selectedTabId?(): string | undefined;
  waitForTab?(deadline: number, signal: AbortSignal): Promise<void> | undefined;
  call(
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    isolated?: boolean,
  ): Promise<Record<string, unknown>>;
  waiting?(reason: "missing" | "disabled" | "moving" | "covered" | "change"): void;
}

export interface ContentBoundary {
  readonly nonce: string;
  readonly origin: string;
}

export const DEADLINE_MS = 180_000;
const SESSION = "browser";

// The official foreground server keeps its daemon inside the same process sandbox.
// A command-per-call launch loses descendants when the guest tears down the command.
export class BrowserSession {
  private client?: AgentBrowserMcpClient;
  private process?: BrowserProcess;
  private tabs?: SharedTabs;
  private blocked?: PluginUnavailableError;
  private recovery?: { personal: boolean } | "used";
  private pending = Promise.resolve();
  private locator?: { parent: string; value: BrowserToolContext["located"] };
  private opened = false;
  private isolated = false;

  constructor(
    readonly sandbox: BrowserSandbox,
    readonly lifetime: AbortSignal,
  ) {}

  async run<T>(signal: AbortSignal, execute: (context: BrowserToolContext) => Promise<T>, parent?: string): Promise<T> {
    const abortSignal = AbortSignal.any([signal, this.lifetime, AbortSignal.timeout(DEADLINE_MS)]);
    const result = this.pending.then(async () => {
      abortSignal.throwIfAborted();
      if (this.blocked) throw this.blocked;
      const previous = this.locator;
      this.locator = undefined;
      const context: BrowserToolContext = {
        located: parent && previous?.parent === parent ? previous.value : undefined,
        sandbox: this.sandbox,
        abortSignal,
        selectedTabId: this.tabs ? () => this.tabs?.selectedTabId : undefined,
        waitForTab: (deadline, signal) => this.tabs?.waitForTab(deadline, signal),
        call: (tool, args, signal, isolated) => this.call(tool, args, signal, isolated),
      };
      const value = await execute(context).catch(async (error: unknown) => {
        if (abortSignal.aborted && !this.process) this.blocked = new BrowserUnavailableError("Browser cancelled.");
        if (error instanceof PluginUnavailableError) {
          this.blocked = error;
          await this.release();
        }
        abortSignal.throwIfAborted();
        throw error;
      });
      if (parent && context.located && context.located !== previous?.value)
        this.locator = { parent, value: context.located };
      return value;
    });
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async release() {
    const process = this.process;
    this.client = undefined;
    this.process = undefined;
    this.tabs = undefined;
    this.locator = undefined;
    this.opened = false;
    try {
      await process?.kill();
    } catch {
      throw new BrowserUnavailableError("Could not release the previous browser controller.");
    }
  }

  private async start(signal: AbortSignal, isolated: boolean): Promise<AgentBrowserMcpClient> {
    const recovery = this.recovery;
    const process = await this.sandbox.start(signal, { isolated }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof PluginUnavailableError) throw error;
      if (recovery) throw new BrowserUnavailableError("Could not start the browser controller.");
      // A lookup failure still permits an explicitly authorized isolated open.
      this.recovery = "used";
      throw error;
    });
    this.isolated = isolated;
    this.process = process;
    if (recovery && recovery !== "used") {
      this.recovery = "used";
      if (recovery.personal !== !!process.cdpEndpoint)
        throw new BrowserUnavailableError("The previous browser context is unavailable.");
    }
    let cancelling: Promise<void> | undefined;
    const abort = () => {
      cancelling = this.release();
      void cancelling.catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    let client;
    try {
      signal.throwIfAborted();
      client = await connectAgentBrowserMcp(process, { timeout: 15000 });
      signal.throwIfAborted();
    } catch (error) {
      await (cancelling ?? this.release());
      signal.throwIfAborted();
      // No command was sent. Never repeat a Chrome authorization handshake.
      if (this.recovery || process.cdpEndpoint || error instanceof AgentBrowserMcpError)
        throw new BrowserUnavailableError("Browser initialization failed.");
      this.recovery = "used";
      return this.start(signal, isolated);
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (client.serverInfo.name !== "agent-browser" || client.serverInfo.version !== AGENT_BROWSER_SANDBOX_VERSION)
      throw new BrowserUnavailableError("Browser executable and tool catalog versions do not match.");
    if (process.cdpEndpoint) {
      const tabs = (this.tabs = new SharedTabs(process.cdpEndpoint));
      process.observeTabs?.(tabs);
    }
    return client;
  }

  private async disconnect(signal: AbortSignal): Promise<never> {
    const personal = !!this.process?.cdpEndpoint;
    await this.release();
    signal.throwIfAborted();
    if (this.recovery) throw new BrowserUnavailableError("Browser connection lost again.");
    this.recovery = { personal };
    throw lostConnection(this.isolated);
  }

  private async call(tool: string, args: Record<string, unknown>, signal: AbortSignal, isolated = false) {
    signal.throwIfAborted();
    if (this.recovery && this.recovery !== "used" && (tool !== "agent_browser_open" || isolated !== this.isolated))
      throw lostConnection(this.isolated);
    const opening =
      tool === "agent_browser_open" ||
      tool === "agent_browser_tab_new" ||
      (tool === "agent_browser_read" && typeof args.url === "string");
    if (!this.opened && !opening) throw new Error("Open the authorized site with browser__open first.");
    if (args.url !== undefined && tool !== "agent_browser_wait_for_url") {
      if (typeof args.url !== "string") throw new Error("Expected a browser URL.");
      if (!webPage(args.url)) throw new Error("Use an HTTP(S) URL without credentials.");
    }
    if (tool === "agent_browser_upload") {
      if (!Array.isArray(args.files) || !args.files.every((f) => typeof f === "string"))
        throw new Error("Expected workspace files");
      args.files = await this.sandbox.uploadFiles(args.files, signal);
    }
    if (isolated && this.client && !this.isolated)
      throw new Error("Close the current browser session before opening an isolated browser.");
    // Calls are serialized by run(). Only cache a successful startup.
    const client = (this.client ??= await this.start(signal, isolated));
    const invoke = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (this.process?.disconnected) return this.disconnect(signal);
      const result = await client
        .callTool(name, { ...input, session: SESSION }, { signal, timeout: DEADLINE_MS })
        .catch((error: unknown) => {
          // A JSON-RPC error settles this request only. Never replay a dispatched command.
          if (error instanceof AgentBrowserMcpError && !this.process?.disconnected) {
            const endpoint = this.process?.cdpEndpoint;
            if (endpoint && error.message.includes(endpoint))
              throw new AgentBrowserMcpError({ code: error.code, message: "Chrome rejected the request." });
            throw error;
          }
          return this.disconnect(signal);
        });
      if (result.isError && this.process?.disconnected) return this.disconnect(signal);
      if (name === "agent_browser_batch") return { rows: result.structuredContent?.response };
      if (name === "agent_browser_click" && result.isError && typeof input.selector === "string") {
        const response = clickRefusal.safeParse(result.structuredContent?.response).data;
        // Only classify structured native hit-test refusals. A free-form MCP
        // failure, including an observation failure after dispatch, is terminal.
        if (response) {
          const prefix = "Element '" + input.selector + "' ";
          if (response.error === prefix + "is disabled, so the click would not reach it")
            throw new BlockedClick("disabled");
          if (
            response.error.startsWith(prefix + "is covered by <") &&
            response.error.endsWith(
              "> at its click point, so the input would land on that element instead. Dismiss or interact with the covering element first (it is often a dialog, banner, or sticky header).",
            )
          )
            throw new BlockedClick("covered");
        }
      }
      const data = browserResult(name, result, this.process?.cdpEndpoint);
      // Launch metadata can contain the private WebSocket URL.
      delete data.lifecycle;
      return name === "agent_browser_screenshot"
        ? { _boundary: data._boundary, image: screenshotImage(result.content) }
        : data;
    };
    let value: Record<string, unknown>;
    if (this.tabs) value = await this.tabs.route(invoke, tool, args, opening, signal);
    else if (
      (this.process?.sessionBrowser || this.opened) &&
      opening &&
      typeof args.url === "string" &&
      tool !== "agent_browser_tab_new"
    )
      value = await openSessionPage(invoke, tool, args, args.url);
    else value = await invoke(tool, args);
    if (!this.tabs && opening) value.browserContext = this.sandbox.headed ? "temporary" : "headless";
    if (opening) this.opened = true;
    // Chrome suspends animation frames in minimized windows. The CLI waits for
    // two such frames before clicking. Keep the selected tab live without raising it.
    if (this.sandbox.headed && (opening || tool === "agent_browser_tab_switch" || args.newTab === true)) {
      await invoke("agent_browser_tab_keep", { keep: "live" });
    }
    if (tool === "agent_browser_close") {
      // The guest fences updates to existing files while the browser is running.
      // Release the foreground server too, even if this turn continues.
      // Explicit close destroys the sandbox browser as well. EOF alone would park it.
      if (!this.process?.sessionBrowser) await client.close().catch(() => undefined);
      await this.release();
    }
    return value;
  }

  async dispose() {
    this.blocked = new BrowserUnavailableError("Browser disposed.");
    await this.pending;
    const client = this.client;
    try {
      if (client) {
        if (this.opened && !this.process?.sessionBrowser)
          await client.callTool("agent_browser_close", { session: SESSION }, { timeout: 5000 }).catch(() => undefined);
        await client.close().catch(() => undefined);
      }
    } finally {
      try {
        await this.release();
      } finally {
        await this.sandbox.dispose?.();
      }
    }
  }
}

const clickRefusal = z.object({
  success: z.literal(false),
  data: z.null(),
  error: z.string(),
  _boundary: z.object({ origin: z.literal("unknown"), nonce: z.string().regex(/^[a-f0-9]{32}$/u) }),
});

export class BlockedClick extends Error {
  constructor(readonly reason: "covered" | "disabled") {
    super("Browser refused the click before dispatch.");
  }
}

interface McpCallResult {
  readonly content?: readonly { readonly text?: string; readonly type: string }[];
  readonly isError?: boolean;
  readonly structuredContent?: {
    readonly response?: { readonly data?: unknown; readonly _boundary?: ContentBoundary } | null;
  };
}

function browserResult(tool: string, result: McpCallResult, endpoint?: string): Record<string, unknown> {
  if (result.isError === true) {
    const text = result.content?.find((part) => part.type === "text")?.text ?? "unknown error";
    if (endpoint && text.includes(endpoint)) throw new Error("Chrome disconnected. Check the browser connection.");
    throw new Error(`agent-browser ${tool} failed: ${text}`);
  }
  const response = result.structuredContent?.response;
  const data = response?.data ?? null;

  const boundary = response?._boundary;
  if (
    typeof boundary?.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(boundary.nonce) ||
    typeof boundary.origin !== "string"
  ) {
    throw new Error(
      "agent-browser did not return valid content boundary metadata. Check the sandbox CLI version before retrying.",
    );
  }
  const output = data !== null && typeof data === "object" && !Array.isArray(data) ? data : { data };
  return { ...output, _boundary: boundary };
}
