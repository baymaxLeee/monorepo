import assert from "node:assert/strict";
import test from "node:test";

import { SharedTabs } from "./tabs.js";

test("a tab that navigates between discovery and selection cannot be observed or acted on", async () => {
  const tabs = new SharedTabs("ws://127.0.0.1:1234/devtools/browser");
  const page = {
    targetId: "target",
    tabId: "t1",
    url: "https://example.org/path?item=1#edit",
    type: "page",
    title: "Form",
    active: true,
  };
  const calls: string[] = [];
  const invoke = async (name: string, input: Record<string, unknown>) => {
    calls.push(name);
    if (name === "agent_browser_tab_list") return { tabs: [page] };
    if (name === "agent_browser_connect") return { reused: true };
    if (name === "agent_browser_tab_switch") {
      assert.equal(input.tab, page.targetId);
      return { ...page, url: "https://private.example.org/" };
    }
    throw new Error("Unexpected call");
  };
  await assert.rejects(
    tabs.route(invoke, "agent_browser_open", { url: page.url, observe: true }, true),
    /tab changed/u,
  );
  await assert.rejects(tabs.route(invoke, "agent_browser_snapshot", {}, false), /authorized/u);
  assert.deepEqual(calls, ["agent_browser_tab_list", "agent_browser_connect", "agent_browser_tab_switch"]);
});
