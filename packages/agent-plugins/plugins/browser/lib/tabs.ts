import { setTimeout as delay } from "node:timers/promises";

import { AgentBrowserMcpError } from "@agent-browser/sandbox";
import type { JSONSchema7 } from "@ai-sdk/provider";
import { ToolBlockedError } from "@repo/runtime-core";
import { z } from "zod";

import type { BrowserTabEvents, BrowserToolContext } from "./browser.js";
import { condition, ConditionError, DEFAULT_CONDITION_MS, timeout } from "./condition.js";
import { BrowserUnavailableError } from "./errors.js";
import { pageOperation } from "./operations.js";

type Data = Record<string, unknown>;
type Call = (name: string, input: Data) => Promise<Data>;
const tabSchema = z.object({
  targetId: z.string().min(1),
  tabId: z.string().min(1),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  type: z.string(),
});
const listSchema = z.array(tabSchema);
type Tab = z.infer<typeof tabSchema>;
export const tabInfo = tabSchema.pick({ tabId: true, active: true, url: true, title: true });
const tabInventory = z.array(tabInfo);

export function webPage(url: string) {
  const target = URL.parse(url);
  return target && ["http:", "https:"].includes(target.protocol) && !target.username && !target.password;
}

async function observe(call: Call, result: Data) {
  const snapshot = await call("agent_browser_snapshot", { interactive: true });
  return {
    ...result,
    _boundary: snapshot._boundary,
    observation: { origin: snapshot.origin, snapshot: { tree: snapshot.snapshot, refs: snapshot.refs } },
  };
}

function matchingTab(candidates: Tab[]) {
  const active = candidates.filter((tab) => tab.active);
  if (candidates.length > 1 && active.length !== 1)
    throw new Error("Multiple Chrome tabs match this URL. Select the intended tab before opening it.");
  return active[0] ?? candidates[0];
}

async function switchTo(call: Call, tab: Tab) {
  const result = await call("agent_browser_tab_switch", { tab: tab.targetId });
  if (result.targetId !== tab.targetId || result.url !== tab.url)
    throw new Error("The selected tab changed. Check the requested page before reopening it.");
  return result;
}

/** Reattach without navigating away from a live page or overwriting another turn's draft. */
export async function openSessionPage(call: Call, tool: string, args: Data, url: string) {
  const list = await call("agent_browser_tab_list", {});
  const pages = listSchema.parse(list.tabs).filter((tab) => tab.type === "page");
  const href = new URL(url).href;
  const match = matchingTab(pages.filter((tab) => tab.url === href));
  if (!match) {
    if (pages.some((tab) => tab.active && webPage(tab.url))) await call("agent_browser_tab_new", {});
    return call(tool, args);
  }
  let result = await switchTo(call, match);
  if (tool === "agent_browser_read") {
    const { url: _, ...options } = args;
    result = await call(tool, options);
  } else if (args.observe === true) result = await observe(call, result);
  return { ...result, reusedTab: true };
}

const multipleTabs = "Multiple tabs opened. Inspect tools.browser__tab_list() before switching.";

/** The controller sees the browser inventory. Only claimed pages may enter a tool result. */
export class SharedTabs implements BrowserTabEvents {
  private readonly claimed = new Map<string, string>();
  private readonly created = new Set<string>();
  private pinned = false;
  private selected?: string;
  // A browser target can exist before it has a document. Keep that evidence
  // independently of the action's deadline and the controller's current focus.
  private readonly pending = new Map<string, "created" | "blank" | "navigated">();
  private activation?: { source: string; until: number; children: Set<string>; follow: boolean; notify?: () => void };

  constructor(private readonly endpoint: string) {}

  get selectedTabId() {
    return this.selected && this.claimed.get(this.selected);
  }

  opened(opener: string, target: string) {
    const action = this.activation;
    if (!action || action.source !== opener || !this.claimed.has(opener) || this.claimed.has(target)) return;
    if (performance.now() > action.until) return;
    this.pending.set(target, "created");
    action.children.add(target);
    action.notify?.();
  }

  navigated(target: string) {
    if (!this.pending.has(target)) return;
    this.pending.set(target, "navigated");
    if (this.activation?.children.has(target)) this.activation.notify?.();
  }

  closed(target: string) {
    this.pending.delete(target);
    this.claimed.delete(target);
    this.created.delete(target);
    if (this.selected === target) this.selected = undefined;
    if (this.activation?.source === target || this.activation?.children.has(target)) {
      this.activation.notify?.();
      this.activation = undefined;
    }
  }

  // An explicit wait can extend the activation window. No tab_list polling
  // is necessary while Chrome has not reported a child.
  waitForTab(deadline: number, signal: AbortSignal) {
    const action = this.activation;
    if (!action) return;
    if (action.children.size > 1) throw new ConditionError(multipleTabs);
    if (action.until < performance.now()) return;
    if (action.children.size && ![...action.children].some((id) => this.pending.get(id) === "blank")) return;
    signal.throwIfAborted();
    action.until = deadline;
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        action.notify = undefined;
        if (signal.aborted || !action.children.size) {
          this.activation = undefined;
          reject(
            signal.reason ??
              new ConditionError("No new tab appeared. Inspect tools.browser__tab_list() before acting."),
          );
        } else resolve();
      };
      const timer = setTimeout(done, Math.ceil(deadline - performance.now()));
      action.notify = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async inventory(call: Call) {
    try {
      // Listing attaches via the host's CDP setting. Pinning on first attach would
      // create an extra blank tab. Enable strict binding on the live connection.
      const list = await call("agent_browser_tab_list", {});
      if (!this.pinned) {
        const connected = await call("agent_browser_connect", { target: this.endpoint, pinTab: true });
        if (connected.reused !== true) throw new Error("Chrome connection changed");
        this.pinned = true;
      }
      const tabs = listSchema.parse(list.tabs).filter((tab) => tab.type === "page");
      const openedTabs: Tab[] = [];
      for (const tab of tabs) {
        const state = this.pending.get(tab.targetId);
        if (!state) continue;
        if (!tab.url || tab.url === "about:blank") {
          // A navigation event can race an inventory response from before it.
          if (state === "created") this.pending.set(tab.targetId, "blank");
          continue;
        }
        this.pending.delete(tab.targetId);
        if (!webPage(tab.url)) continue;
        this.claimed.set(tab.targetId, tab.tabId);
        openedTabs.push(tab);
      }
      return { tabs, openedTabs, _boundary: list._boundary };
    } catch (error) {
      if (error instanceof ToolBlockedError || error instanceof AgentBrowserMcpError) throw error;
      this.selected = undefined;
      throw new BrowserUnavailableError(
        "无法连接现有 Chrome。请检查 chrome://inspect/#remote-debugging，并在 Chrome 中确认本次连接。",
      );
    }
  }

  private async select(call: Call, tab: Tab) {
    this.selected = undefined;
    const result = await switchTo(call, tab);
    this.claimed.set(tab.targetId, tab.tabId);
    this.selected = tab.targetId;
    return result;
  }

  private async open(call: Call, tool: string, args: Data) {
    if (typeof args.url !== "string") throw new Error("Specify an authorized HTTP(S) URL for Chrome.");
    const url = new URL(args.url).href;
    const { tabs } = await this.inventory(call);
    const matches = tool === "agent_browser_tab_new" ? [] : tabs.filter((tab) => tab.url === url);
    const owned = matches.filter((tab) => this.claimed.has(tab.targetId));
    const candidates = owned.length ? owned : matches;
    let match: Tab | undefined;
    try {
      match = matchingTab(candidates);
    } catch (error) {
      this.selected = undefined;
      throw error;
    }
    let result: Data;
    if (match) {
      result = await this.select(call, match);
      if (args.observe === true) result = await observe(call, result);
    } else {
      // Only navigate a blank tab we just created. A direct open would replace
      // the user's current page, and tab_new(url) does not wait for page load.
      this.selected = undefined;
      const fresh = await call("agent_browser_tab_new", { label: args.label });
      if (typeof fresh.targetId !== "string" || typeof fresh.tabId !== "string")
        throw new Error("Chrome did not create a tab.");
      const navigation = await call("agent_browser_open", tool === "agent_browser_open" ? args : { url });
      if (navigation.targetId !== fresh.targetId) throw new Error("The new tab changed.");
      this.created.add(fresh.targetId);
      this.claimed.set(fresh.targetId, fresh.tabId);
      this.selected = fresh.targetId;
      result = { ...navigation, tabId: fresh.tabId };
    }
    if (tool === "agent_browser_read") {
      const { url: _, ...options } = args;
      result = await call(tool, options);
    }
    return { ...result, browserContext: "chrome", reusedTab: Boolean(match) };
  }

  // Follow a single child once. A list or explicit switch must never also
  // change focus underneath the caller. Only wait for loading on observation.
  private async follow(call: Call, observePage: boolean, signal?: AbortSignal): Promise<Tab[]> {
    const action = this.activation;
    if (!action?.follow || !action.children.size || this.selected !== action.source) return [];
    for (;;) {
      const { openedTabs } = await this.inventory(call);
      const remaining = action.until - performance.now();
      const [only] = action.children.size === 1 ? action.children : [];
      if (only && this.pending.has(only)) {
        if (!observePage || remaining <= 0) return openedTabs;
        const pending = signal && this.waitForTab(action.until, signal);
        await (pending ?? delay(Math.min(40, remaining), undefined, { signal }));
        continue;
      }
      action.follow = false;
      const page = openedTabs.find((tab) => tab.targetId === only);
      if (page) {
        await this.select(call, page);
        await call("agent_browser_tab_keep", { keep: "live" });
        page.active = true;
      }
      return openedTabs;
    }
  }

  async route(call: Call, tool: string, args: Data, opening: boolean, signal?: AbortSignal): Promise<Data> {
    if (opening) {
      this.activation = undefined;
      return this.open(call, tool, args);
    }
    if (tool === "agent_browser_close") return call(tool, args);
    if (
      tool === "agent_browser_tab_list" ||
      tool === "agent_browser_tab_switch" ||
      tool === "agent_browser_tab_close"
    ) {
      const { tabs: all, openedTabs, _boundary } = await this.inventory(call);
      const tabs = all.filter((tab) => this.claimed.has(tab.targetId) && webPage(tab.url));
      const changes = openedTabs.length ? { openedTabs } : {};
      if (tool === "agent_browser_tab_list") {
        if (this.activation?.children.size && openedTabs.length) this.activation.follow = false;
        return { tabs, _boundary, ...changes };
      }
      const target = tabs.find((tab) =>
        args.tab === undefined ? tab.active : args.tab === tab.tabId || args.tab === tab.targetId,
      );
      if (!target)
        throw new Error("This tab has not been opened by this task. Use browser__open with its authorized URL.");
      this.activation = undefined;
      if (tool === "agent_browser_tab_switch") {
        const result = await this.select(call, target);
        for (const page of openedTabs) page.active = page.targetId === target.targetId;
        return { ...result, ...changes };
      }
      if (!this.created.has(target.targetId)) throw new Error("Keep the user's existing Chrome tab open.");
      if (target.active) this.selected = undefined;
      const result = await call(tool, { tab: target.targetId });
      this.closed(target.targetId);
      return result;
    }
    if (!this.selected) throw new Error("Open the authorized Chrome page first.");
    if (tool.startsWith("agent_browser_dialog_") || tool === "agent_browser_set_viewport")
      throw new ConditionError("Native dialogs and viewport changes require a temporary browser.");
    if (
      [
        "agent_browser_eval",
        "agent_browser_console",
        "agent_browser_errors",
        "agent_browser_network_requests",
      ].includes(tool)
    )
      throw new Error("Page scripts and diagnostic logs are unavailable on personal Chrome. Use browser__snapshot.");
    if (args.newTab === true) throw new Error("Use browser__open with the authorized link URL.");
    // A delayed switch can invalidate a selector or its hit test. Require a
    // fresh observation instead of sending pending input to a different page.
    const operation = pageOperation(tool, args);
    const arrived = await this.follow(call, operation === "read", signal);
    if (arrived.length && operation !== "read")
      throw new ConditionError("A tab opened. Inspect tools.browser__tab_list() and a fresh snapshot before acting.");
    if (operation !== "act") {
      const result = await call(tool, args);
      return arrived.length ? { ...result, openedTabs: arrived } : result;
    }
    const action = (this.activation = {
      source: this.selected,
      until: Infinity,
      children: new Set<string>(),
      follow: true,
    });
    let result;
    try {
      result = await call(tool, args);
    } catch (error) {
      // An observation can fail after a successful dispatch. Retain a known
      // child for inspection without replaying the action.
      if (action.children.size) action.until = performance.now() + DEFAULT_CONDITION_MS;
      else this.activation = undefined;
      throw error;
    }
    action.until = performance.now() + DEFAULT_CONDITION_MS;
    const openedTabs = await this.follow(call, args.observe === true, signal);
    if (!openedTabs.length) return result;
    const output = { ...result, openedTabs };
    return args.observe === true && openedTabs.some((t) => t.active) ? observe(call, output) : output;
  }
}

export const waitForNewTab = {
  name: "wait_for_new_tab",
  effect: "unknown" as const,
  description: "Wait for one new web tab after a single action, using the tab IDs from before that action.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      previous: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      timeoutMs: timeout,
    },
    required: ["previous"],
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const { deadline, wait, ready } = condition(ctx, input.timeoutMs);
    const before = new Set(input.previous as string[]);
    for (;;) {
      const pending = ctx.waitForTab?.(deadline, ctx.abortSignal);
      if (pending) {
        await pending;
        ready();
      }
      const result = await ctx.call("agent_browser_tab_list", {}, ctx.abortSignal);
      const added = tabInventory.parse(result.tabs).filter((tab) => !before.has(tab.tabId));
      if (added.length > 1) throw new ConditionError(multipleTabs);
      const tab = added[0];
      if (tab && webPage(tab.url)) {
        if (!tab.active) await ctx.call("agent_browser_tab_switch", { tab: tab.tabId }, ctx.abortSignal);
        return { ...tab, active: true };
      }
      await wait("change");
    }
  },
};
