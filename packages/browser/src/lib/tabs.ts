import { z } from "zod";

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

/** The controller sees the browser inventory. Only claimed pages may enter a tool result. */
export class SharedTabs {
  private readonly claimed = new Set<string>();
  private readonly created = new Set<string>();
  private pinned = false;
  private ready = false;

  constructor(private readonly endpoint: string) {}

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
      return { tabs: listSchema.parse(list.tabs).filter((tab) => tab.type === "page"), _boundary: list._boundary };
    } catch {
      this.ready = false;
      throw new Error("无法连接现有 Chrome。请检查 chrome://inspect/#remote-debugging，并在 Chrome 中确认本次连接。");
    }
  }

  private async select(call: Call, tab: Tab) {
    this.ready = false;
    const result = await call("agent_browser_tab_switch", { tab: tab.targetId });
    if (result.targetId !== tab.targetId || result.url !== tab.url)
      throw new Error("The selected tab changed. Check the requested page before reopening it.");
    this.claimed.add(tab.targetId);
    this.ready = true;
    return result;
  }

  private async open(call: Call, tool: string, args: Data) {
    if (typeof args.url !== "string") throw new Error("Specify an authorized HTTP(S) URL for Chrome.");
    const url = new URL(args.url).href;
    const { tabs } = await this.inventory(call);
    const matches = tool === "agent_browser_tab_new" ? [] : tabs.filter((tab) => tab.url === url);
    const match = matches.find((tab) => this.claimed.has(tab.targetId) && tab.active) ?? matches[0];
    let result: Data;
    if (match) {
      result = await this.select(call, match);
      if (args.observe === true) {
        const snapshot = await call("agent_browser_snapshot", { interactive: true });
        result = {
          ...result,
          _boundary: snapshot._boundary,
          observation: { origin: snapshot.origin, snapshot: { tree: snapshot.snapshot, refs: snapshot.refs } },
        };
      }
    } else {
      // Only navigate a blank tab we just created. A direct open would replace
      // the user's current page, and tab_new(url) does not wait for page load.
      this.ready = false;
      const fresh = await call("agent_browser_tab_new", { label: args.label });
      if (typeof fresh.targetId !== "string") throw new Error("Chrome did not create a tab.");
      const navigation = await call("agent_browser_open", tool === "agent_browser_open" ? args : { url });
      if (navigation.targetId !== fresh.targetId) throw new Error("The new tab changed.");
      this.created.add(fresh.targetId);
      this.claimed.add(fresh.targetId);
      this.ready = true;
      result = { ...navigation, tabId: fresh.tabId };
    }
    if (tool === "agent_browser_read") {
      const { url: _, ...options } = args;
      result = await call(tool, options);
    }
    return { ...result, browserContext: "chrome", reusedTab: Boolean(match) };
  }

  async route(call: Call, tool: string, args: Data, opening: boolean): Promise<Data> {
    if (opening) return this.open(call, tool, args);
    if (tool === "agent_browser_close") return call(tool, args);
    if (
      tool === "agent_browser_tab_list" ||
      tool === "agent_browser_tab_switch" ||
      tool === "agent_browser_tab_close"
    ) {
      const inventory = await this.inventory(call);
      const tabs = inventory.tabs.filter((tab) => this.claimed.has(tab.targetId));
      if (tool === "agent_browser_tab_list") return { ...inventory, tabs };
      const target = tabs.find((tab) =>
        args.tab === undefined ? tab.active : args.tab === tab.tabId || args.tab === tab.targetId,
      );
      if (!target)
        throw new Error("This tab has not been opened by this task. Use browser__open with its authorized URL.");
      if (tool === "agent_browser_tab_switch") return this.select(call, target);
      if (!this.created.has(target.targetId)) throw new Error("Keep the user's existing Chrome tab open.");
      if (target.active) this.ready = false;
      const result = await call(tool, { tab: target.targetId });
      this.claimed.delete(target.targetId);
      this.created.delete(target.targetId);
      return result;
    }
    if (!this.ready) throw new Error("Open the authorized Chrome page first.");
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
    return call(tool, args);
  }
}
