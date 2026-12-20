import assert from "node:assert/strict";
import test from "node:test";

import { SharedTabs } from "./tabs.js";

function page(id: string, url = "https://example.com/" + id) {
  return { targetId: id, tabId: "t-" + id, title: id, type: "page", url, active: id === "home" };
}

async function popupFixture() {
  const shared = new SharedTabs("private");
  const home = page("home");
  const pages = [home, page("personal")];
  const calls: string[] = [];
  const invoke = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    calls.push(name);
    switch (name) {
      case "agent_browser_tab_list":
        return { tabs: pages };
      case "agent_browser_connect":
        return { reused: true };
      case "agent_browser_tab_switch":
        for (const tab of pages) tab.active = tab.targetId === input.tab;
        return pages.find((tab) => tab.active)!;
      case "agent_browser_get_url":
        return { url: pages.find((tab) => tab.active)!.url };
      case "agent_browser_tab_keep":
      case "agent_browser_click":
      case "agent_browser_select":
      case "agent_browser_press":
        return {};
      default:
        throw new Error("Unexpected call " + name);
    }
  };
  const run = (name: string, input = {}) => shared.route(invoke, "agent_browser_" + name, input, name === "open");
  await run("open", { url: home.url });
  calls.length = 0;
  return { shared, pages, calls, run };
}

test("personal Chrome refuses viewport changes and native dialog operations before dispatch", async () => {
  const { calls, run } = await popupFixture();
  for (const name of ["set_viewport", "dialog_status", "dialog_accept", "dialog_dismiss"]) {
    await assert.rejects(run(name), /temporary browser/u);
  }
  assert.deepEqual(calls, []);
});

test("normal clicks never poll, expose preexisting children or adopt unrelated foreground tabs", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  pages.push(page("older"));
  shared.opened("home", "older");
  await run("click");
  shared.opened("personal", "other");
  pages.push({ ...page("other"), active: true });
  assert.equal((await run("get_url")).url, pages[0]!.url);
  assert.deepEqual(calls, ["agent_browser_click", "agent_browser_get_url"]);
  assert.deepEqual((await run("tab_list")).tabs, [pages[0]]);
  await assert.rejects(run("tab_switch", { tab: "other" }), /not been opened/u);
});

test("a delayed child navigates out of about:blank before use, without a second click", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("click");
  const child = page("child", "about:blank");
  pages.push(child);
  shared.opened("home", "child");
  setTimeout(() => {
    child.url = "https://admin.example.com/products";
  }, 10);
  assert.deepEqual(await run("get_url"), { url: "https://admin.example.com/products", openedTabs: [child] });
  assert.equal(calls.filter((name) => name === "agent_browser_click").length, 1);
  assert.equal(calls.filter((name) => name === "agent_browser_tab_switch").length, 1);
  assert.equal(calls.filter((name) => name === "agent_browser_tab_keep").length, 1);
  await assert.rejects(run("tab_close"), /Keep/u);
  await run("tab_switch", { tab: "t-home" });
  assert.equal((await run("get_url")).url, pages[0]!.url);
});

test("multiple child tabs stay selectable without picking one by position, URL or focus", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("press", { key: "Enter" });
  for (const id of ["first", "second"]) {
    pages.push(page(id, "https://example.com/same"));
    shared.opened("home", id);
  }
  const list = await run("tab_list");
  assert.deepEqual(list.tabs, [pages[0], pages[2], pages[3]]);
  assert.deepEqual(list.openedTabs, [pages[2], pages[3]]);
  assert.ok(!calls.includes("agent_browser_tab_switch"));
  assert.throws(() => shared.waitForTab(performance.now() + 500, new AbortController().signal), /Multiple tabs/u);
  assert.equal((await run("tab_switch", { tab: "t-second" })).targetId, "second");
});

test("listing is passive and switching to a requested task tab never briefly selects a different one", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("select", { selector: "#menu", values: ["Report"] });
  pages.push(page("report"));
  shared.opened("home", "report");
  const list = await run("tab_list");
  assert.deepEqual(list.tabs, [pages[0], pages[2]]);
  assert.equal(pages[0]!.active, true);
  await run("click");
  pages.push(page("later"));
  shared.opened("home", "later");
  await run("tab_switch", { tab: "t-report" });
  assert.equal(calls.filter((call) => call === "agent_browser_tab_switch").length, 1);
  assert.deepEqual((await run("tab_list")).tabs, [pages[0], pages[2], pages[3]]);
});

test("shortcuts can open a page and a late sibling stays discoverable without taking focus", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("press", { key: "F2" });
  pages.push(page("first"));
  shared.opened("home", "first");
  assert.equal((await run("get_url")).url, pages[2]!.url);
  pages.push(page("second"));
  shared.opened("home", "second");
  const list = await run("tab_list");
  assert.deepEqual(list.tabs, [pages[0], pages[2], pages[3]]);
  assert.equal(pages[2]!.active, true);
  assert.equal(calls.filter((call) => call === "agent_browser_tab_switch").length, 1);
});

test("an initially blank child remains associated with its opener across observations", async () => {
  const { shared, pages, run } = await popupFixture();
  await run("click");
  const blank = page("export", "about:blank");
  pages.push(blank);
  shared.opened("home", blank.targetId);
  assert.deepEqual((await run("tab_list")).tabs, [pages[0]]);
  const signal = new AbortController().signal;
  const navigation = shared.waitForTab(performance.now() + 5000, signal);
  assert.ok(navigation);
  blank.url = "https://reports.example.com/complete";
  shared.navigated(blank.targetId);
  await navigation;
  assert.deepEqual((await run("tab_list")).tabs, [pages[0], blank]);
  assert.equal((await run("tab_switch", { tab: blank.tabId })).url, blank.url);
});

test("closing a child removes its claim and never hands control to a different tab", async () => {
  const { shared, pages, run } = await popupFixture();
  await run("click");
  pages.push(page("child"));
  shared.opened("home", "child");
  await run("get_url");
  shared.closed("child");
  await assert.rejects(run("get_url"), /authorized/u);
  await assert.rejects(run("tab_switch", { tab: "t-child" }), /not been opened/u);
  assert.equal((await run("tab_switch", { tab: "t-home" })).targetId, "home");
});

test("a selected tab change cancels pending attribution and an interrupted wait never dispatches an action", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("click");
  const controller = new AbortController();
  const waiting = shared.waitForTab(performance.now() + 30_000, controller.signal);
  assert.ok(waiting);
  controller.abort();
  await assert.rejects(waiting, /aborted/iu);
  await run("tab_switch", { tab: "t-home" });
  pages.push(page("late"));
  shared.opened("home", "late");
  assert.deepEqual((await run("tab_list")).tabs, [pages[0]]);
  assert.equal(calls.filter((name) => name === "agent_browser_click").length, 1);
});

test("a late popup cannot receive input intended for its opener", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  await run("click");
  pages.push(page("child"));
  shared.opened("home", "child");
  await assert.rejects(run("fill"), /fresh snapshot/u);
  assert.ok(!calls.includes("agent_browser_fill"));
  assert.equal((await run("get_url")).url, pages[2]!.url);
});

test("a page-created non-web or credential-bearing URL never enters the task list", async () => {
  const { shared, pages, calls, run } = await popupFixture();
  for (const [id, url] of [
    ["settings", "chrome://settings/"],
    ["credentials", "https://user:secret@example.com/"],
  ] as const) {
    await run("click");
    pages.push(page(id, url));
    shared.opened("home", id);
    assert.deepEqual((await run("tab_list")).tabs, [pages[0]]);
  }
  assert.ok(!calls.includes("agent_browser_tab_switch"));
});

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

test("reuse the claimed duplicate across focus changes, and refuse ambiguous tabs without exposing them", async () => {
  const tabs = new SharedTabs("private");
  const url = "https://example.com/";
  const other = "https://example.com/other";
  const page = (id: string, active: boolean, url: string) => ({
    targetId: id,
    tabId: id,
    title: "personal",
    type: "page",
    active,
    url,
  });
  const pages = [
    page("one", false, url),
    page("two", true, url),
    page("three", false, other),
    page("four", false, other),
  ];
  const call = async (name: string, args: Record<string, unknown>) => {
    if (name === "agent_browser_tab_list") return { tabs: pages };
    if (name === "agent_browser_connect") return { reused: true };
    if (name === "agent_browser_tab_switch") return pages.find((page) => page.targetId === args.tab)!;
    throw new Error("Unexpected call");
  };
  const open = (url: string) => tabs.route(call, "agent_browser_open", { url }, true);
  assert.equal((await open(url)).targetId, "two");
  pages[1]!.active = false;
  pages[0]!.active = true;
  assert.equal((await open(url)).targetId, "two");
  await assert.rejects(
    open(other),
    /^Error: Multiple Chrome tabs match this URL\. Select the intended tab before opening it\.$/u,
  );
  await assert.rejects(tabs.route(call, "agent_browser_click", {}, false), /Open/);
});
