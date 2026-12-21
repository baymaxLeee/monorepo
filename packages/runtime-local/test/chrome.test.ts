import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { browserExtension } from "@repo/agent-plugins/browser";
import { browserCalls } from "@repo/agent-plugins/browser/testing";
import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { acquireChrome, chromeExecutable as chrome, findUserChrome } from "../src/runtime/chrome";
import { observeChromeTabs } from "../src/runtime/chrome-tabs";

it("waits for Chrome approval before accepting one controller and observing page openers", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("No fixture");
  const connected = once(upstream, "connection");
  const connection = await observeChromeTabs("ws://127.0.0.1:" + address.port, new AbortController().signal);
  const opened = vi.fn();
  const navigated = vi.fn();
  const destroyed = vi.fn();
  connection.observeTabs({ opened, navigated, closed: destroyed });
  try {
    // The controller starts its probe immediately, so Chrome approval must already be complete.
    expect(upstream.clients.size).toBe(1);
    const origin = new WebSocket(connection.endpoint, { origin: "https://example.com" });
    await expect(once(origin, "open")).rejects.toThrow();
    const wrong = new WebSocket(connection.endpoint + "other");
    await expect(once(wrong, "open")).rejects.toThrow();
    const controller = new WebSocket(connection.endpoint);
    await once(controller, "open");
    const [chrome] = (await connected) as [WebSocket];
    const duplicate = new WebSocket(connection.endpoint);
    await expect(once(duplicate, "open")).rejects.toThrow();
    expect(upstream.clients.size).toBe(1);
    const command = once(chrome, "message");
    controller.send('{"id":1}');
    expect(String((await command)[0])).toBe('{"id":1}');
    for (const targetInfo of [
      { type: "page", targetId: "personal" },
      { type: "iframe", targetId: "frame", openerId: "home" },
      { type: "page", targetId: "child", openerId: "home", title: "private" },
    ]) {
      const frame = JSON.stringify({ method: "Target.targetCreated", params: { targetInfo } });
      const received = once(controller, "message");
      chrome.send(frame);
      expect(String((await received)[0])).toBe(frame);
    }
    expect(opened.mock.calls).toEqual([["home", "child"]]);
    for (const url of ["about:blank", "https://example.com/report"]) {
      const received = once(controller, "message");
      chrome.send(
        JSON.stringify({
          method: "Target.targetInfoChanged",
          params: { targetInfo: { type: "page", targetId: "child", url } },
        }),
      );
      await received;
    }
    expect(navigated.mock.calls).toEqual([["child"]]);
    const removed = once(controller, "message");
    chrome.send(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: "child" } }));
    await removed;
    expect(destroyed.mock.calls).toEqual([["child"]]);
    const closed = once(chrome, "close");
    expect(connection.closed).toBe(false);
    controller.close();
    await closed;
    expect(connection.closed).toBe(true);
  } finally {
    connection.close();
    upstream.close();
  }
});

it("disconnects a pending Chrome approval when the tool is cancelled", async () => {
  const chrome = createServer();
  chrome.listen(0, "127.0.0.1");
  await once(chrome, "listening");
  const address = chrome.address();
  if (!address || typeof address === "string") throw new Error("No fixture");
  const lifetime = new AbortController();
  const upgrade = once(chrome, "upgrade");
  const pending = observeChromeTabs("ws://127.0.0.1:" + address.port, lifetime.signal);
  const [, socket] = await upgrade;
  try {
    const disconnected = once(socket, "end");
    socket.resume();
    lifetime.abort();
    await expect(pending).rejects.toBe(lifetime.signal.reason);
    await disconnected;
  } finally {
    socket.destroy();
    chrome.close();
  }
});

it.runIf(process.platform === "darwin")(
  "finds only the daily Chrome on its actual port without profile access",
  async () => {
    const listener = (pid: number, port: number) => "p" + pid + "\nf81\nn127.0.0.1:" + port + "\n";
    const processes = new Map([
      ["10", { executable: chrome, flags: "--headless=new --remote-debugging-port=9222" }],
      ["11", { executable: chrome, flags: "--user-data-dir=/tmp/another-profile" }],
      ["12", { executable: "/other/Google Chrome", flags: "" }],
      ["13", { executable: chrome, flags: "--profile-directory=Default" }],
    ]);
    let listing = "";
    const query = async (file: string, args: string[]) => {
      if (file === "/usr/sbin/lsof") {
        expect(args).toEqual(
          expect.arrayContaining(["-a", "-u", String(process.getuid?.()), "-sTCP:LISTEN", "-iTCP@127.0.0.1"]),
        );
        return listing;
      }
      expect(file).toBe("/bin/ps");
      const proc = processes.get(args[args.indexOf("-p") + 1]);
      if (!proc) return "";
      return args.includes("comm=") ? proc.executable : proc.executable + " " + proc.flags;
    };
    expect(await findUserChrome(query)).toBeUndefined();
    listing = listener(10, 9222) + listener(11, 54321) + listener(12, 9229) + "p13\nn0.0.0.0:3333\nn127.0.0.1:70000\n";
    expect(await findUserChrome(query)).toBeUndefined();
    listing += listener(13, 49838);
    await expect(findUserChrome(query)).resolves.toBe("ws://127.0.0.1:49838/devtools/browser");
    listing += listener(13, 9222);
    await expect(findUserChrome(query)).rejects.toThrow(/多个/u);
  },
);

it.runIf(process.platform === "darwin")(
  "asks for Chrome approval only once on the browser endpoint and releases on denial",
  async () => {
    const requests: string[] = [];
    const refused = createServer((req, res) => {
      requests.push(req.url!);
      res.writeHead(403).end();
    });
    refused.on("upgrade", (req, socket) => {
      requests.push(req.url!);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
    refused.listen(0, "127.0.0.1");
    await once(refused, "listening");
    const address = refused.address();
    if (!address || typeof address === "string") throw new Error("No fixture");
    const findChrome = async () => "ws://127.0.0.1:" + address.port + "/devtools/browser";
    const resources = new AsyncDisposableStack();
    const lifetime = new AbortController();
    const session = browserExtension.activate(
      new LocalBrowserSandbox({
        binary: resolve("dist/agent-browser"),
        supervisor: resolve("dist/supervisor"),
        workspace: tmpdir(),
        controlDirectories: [],
        headless: true,
        findChrome,
      }),
      resources,
      lifetime.signal,
    );
    try {
      const tool = browserExtension.tools.find((t) => t.name === "open")!;
      const open = () =>
        tool.execute({ url: "https://example.invalid/" }, session, lifetime.signal, { toolCallId: "test-call" });
      await expect(open()).rejects.toThrow(/无法连接现有 Chrome/u);
      await expect(open()).rejects.toThrow(/ended/u);
      expect(requests).toEqual(["/devtools/browser"]);
      const lease = await acquireChrome(findChrome);
      lease?.release();
    } finally {
      await resources.disposeAsync();
      refused.closeAllConnections();
      refused.close();
    }
  },
  15000,
);

it.runIf(process.platform === "darwin" && existsSync(chrome))(
  "claims only the requested Chrome tab across attempts and inherits site login in a new tab",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "chrome-test-")));
    const chromeDirectory = join(root, "fixture");
    const options = {
      binary: resolve("dist/agent-browser"),
      supervisor: resolve("dist/supervisor"),
      workspace: root,
      controlDirectories: [],
      headless: true,
      // A test Chrome started by flag uses a GUID rather than interactive approval.
      findChrome: vi.fn(async () => {
        const [port, path] = (await readFile(join(chromeDirectory, "DevToolsActivePort"), "utf8")).trim().split("\n");
        return "ws://127.0.0.1:" + port + path;
      }),
    };
    let loads = 0;
    const site = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/app?workspace=1") {
        loads++;
        res.setHeader("Set-Cookie", "fixture=yes; HttpOnly; Path=/");
        res.end(`<input value="original"><button>Check draft</button>
          <a id="manage" target="_blank" href="/admin">Product management</a>
          <button id="later" onclick="setTimeout(()=>window.open('/admin?later','_blank','noopener'),2200)">Later</button>
          <button id="export" onclick="const w=window.open('about:blank'); setTimeout(()=>w.location='/admin?export',2450)">Export</button>
          <script>
          document.addEventListener("keydown", e => { if (e.key === "F2") window.open("/admin?shortcut", "_blank") });
          localStorage.setItem("user","local");
          const input = document.querySelector("input");
          input.oninput = () => sessionStorage.setItem("draft", input.value);
          document.querySelector("button").onclick = function () {
            this.textContent = "Draft " + sessionStorage.getItem("draft");
          };
          document.title="ready";
        </script>`);
      } else if (req.url?.startsWith("/admin")) {
        res.end('<title>Management</title><button id="save">Save product</button>');
      } else {
        res.end(`<button>${req.headers.cookie === "fixture=yes" ? "Signed in" : "Guest"}</button>
          <script>document.querySelector("button").textContent+=" "+localStorage.getItem("user")</script>`);
      }
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const address = site.address();
    if (!address || typeof address === "string") throw new Error("No fixture");
    const base = "http://127.0.0.1:" + address.port;
    const url = base + "/app?workspace=1#edit";
    const other = base + "/unrelated";
    const child = spawn(
      chrome,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        "--user-data-dir=" + chromeDirectory,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--use-mock-keychain",
        "--password-store=basic",
        "about:blank",
      ],
      { env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" }, stdio: "ignore" },
    );
    const exited = once(child, "exit");
    function attempt() {
      const resources = new AsyncDisposableStack();
      const lifetime = new AbortController();
      return { resources, lifetime, ...browserCalls(new LocalBrowserSandbox(options), resources, lifetime.signal) };
    }
    const first = attempt();
    const next = attempt();
    try {
      const port = await vi.waitFor(
        async () => {
          const [port] = (await readFile(join(chromeDirectory, "DevToolsActivePort"), "utf8")).split("\n");
          expect(port).toMatch(/^\d+$/u);
          return port;
        },
        { timeout: 5000 },
      );
      const endpoint = "http://127.0.0.1:" + port + "/json";
      const pages = async () =>
        (
          (await (await fetch(endpoint + "/list")).json()) as { id: string; url: string; title: string; type: string }[]
        ).filter((p) => p.type === "page");
      for (const target of [url, other]) {
        await fetch(endpoint + "/new?" + encodeURIComponent(target), { method: "PUT" });
      }
      const target = await vi.waitFor(
        async () => {
          const tab = (await pages()).find((p) => p.url === url);
          expect(tab?.title).toBe("ready");
          return tab!;
        },
        { timeout: 5000 },
      );
      const initial = await pages();
      const opened = await first.call("open", { url, observe: true });
      expect(opened).toMatchObject({
        browserContext: "chrome",
        targetId: target.id,
        observation: { snapshot: { tree: expect.stringContaining("original") } },
      });
      expect(JSON.stringify(opened)).not.toContain("/devtools/browser");
      expect(await pages()).toHaveLength(initial.length);
      await expect(acquireChrome(options.findChrome)).rejects.toThrow(/另一项任务/u);
      expect(JSON.stringify(await first.call("tab_list"))).not.toContain(other);
      await expect(first.call("tab_switch", { tab: initial.find((t) => t.url === other)!.id })).rejects.toThrow();
      await expect(first.call("tab_close")).rejects.toThrow();
      await expect(first.call("eval", { js: "1" })).rejects.toThrow(/personal Chrome/u);
      await expect(first.call("open_isolated", { url })).rejects.toThrow(/Close/u);
      await first.call("workflow", { js: 'await tools.browser__fill({selector:"input", text:"unsaved"})' });
      await first.call("close");
      await first.resources.disposeAsync();
      expect(await pages()).toHaveLength(initial.length);

      const resumed = await next.call("open", { url });
      expect(resumed).toMatchObject({
        targetId: target.id,
        observation: { snapshot: { tree: expect.stringContaining("unsaved") } },
      });
      expect(
        await next.call("workflow", {
          js: 'await tools.browser__click({selector:"button:first-of-type"}); return (await tools.browser__get_text({selector:"button:first-of-type"})).text',
        }),
      ).toMatchObject({ result: "Draft unsaved" });
      expect(loads).toBe(1);
      expect(await next.call("read", { url })).toMatchObject({ reusedTab: true, browserContext: "chrome" });
      const fresh = await next.call("open", { url: base + "/app?workspace=2#edit", observe: true });
      expect(fresh).toMatchObject({ observation: { snapshot: { tree: expect.stringContaining("Signed in local") } } });
      expect(await pages()).toHaveLength(initial.length + 1);
      await next.call("open", { url });
      expect(loads).toBe(1);
      const manage = await next.call("click", { selector: "#manage", observe: true });
      expect(manage).toMatchObject({
        openedTabs: [{ url: base + "/admin", active: true }],
        observation: { snapshot: { tree: expect.stringContaining("Save product") } },
      });
      const list = await next.call("tab_list");
      expect(list.tabs).toHaveLength(3);
      expect(JSON.stringify(list)).not.toContain(other);
      await expect(next.call("tab_close")).rejects.toThrow();
      expect(
        await next.call("workflow", {
          js: `const {tabs} = await tools.browser__tab_list();
            await tools.browser__tab_switch({tab:tabs.find(t=>t.url===${JSON.stringify(url)}).tabId});
            const draft = (await tools.browser__get_value({selector:"input"})).value;
            await tools.browser__click({selector:"#later"});
            const opened=await tools.browser__wait_for_new_tab({previous:tabs.map(t=>t.tabId),timeoutMs:5000});
            const dest = {draft, url:(await tools.browser__get_url()).url, text:(await tools.browser__get_text({selector:"#save"})).text};
            await tools.browser__tab_switch({tab:tabs.find(t=>t.url===${JSON.stringify(url)}).tabId});
            return {...dest,openedTabs:[opened],activeTabId:(await tools.browser__tab_list()).tabs.find(t=>t.active).tabId}`,
        }),
      ).toMatchObject({
        result: {
          draft: "unsaved",
          url: base + "/admin?later",
          text: "Save product",
          openedTabs: [{ url: base + "/admin?later" }],
          activeTabId: resumed.tabId,
        },
      });
      expect((await pages()).filter((p) => p.url.startsWith(base + "/admin"))).toHaveLength(2);
      expect(await next.call("get_url")).toMatchObject({ url });
      const shortcut = await next.call("workflow", {
        js: 'const {openedTabs}=await tools.browser__press({key:"F2"}); return {openedTabs,snapshot:(await tools.browser__snapshot()).snapshot}',
      });
      expect(shortcut).toMatchObject({
        result: { openedTabs: [{ url: base + "/admin?shortcut" }], snapshot: expect.stringContaining("Save product") },
      });
      expect(
        await next.call("workflow", {
          js: `await tools.browser__tab_switch({tab:${JSON.stringify(resumed.tabId)}}); return {value:(await tools.browser__get_value({selector:"input"})).value,activeTabId:(await tools.browser__tab_list()).tabs.find(t=>t.active).tabId}`,
        }),
      ).toMatchObject({ result: { activeTabId: resumed.tabId, value: "unsaved" } });
      const exported = await next.call("workflow", {
        js: `const previous = (await tools.browser__tab_list()).tabs.map(t=>t.tabId);
          await tools.browser__click({selector:"#export"});
          const tab = await tools.browser__wait_for_new_tab({previous,timeoutMs:5000});
          return {id:tab.tabId,active:(await tools.browser__tab_list()).tabs.find(t=>t.active).tabId,openedTabs:[tab], url:(await tools.browser__get_url()).url}`,
      });
      expect(exported).toMatchObject({
        result: {
          openedTabs: [{ url: base + "/admin?export" }],
          id: (exported.result as { active: string }).active,
          url: base + "/admin?export",
        },
      });
      await next.call("tab_switch", { tab: resumed.tabId });
      expect((await pages()).filter((p) => p.url.startsWith(base + "/admin"))).toHaveLength(4);
      expect(loads).toBe(1);
      await fetch(endpoint + "/close/" + target.id);
      await vi.waitFor(async () => expect((await pages()).some((p) => p.id === target.id)).toBe(false));
      await expect(next.call("snapshot")).rejects.toThrow();
      next.lifetime.abort();
      await next.resources.disposeAsync();
      expect((await pages()).map((p) => p.url)).toContain(other);
      const cancelled = attempt();
      try {
        await cancelled.call("open", { url: base + "/app?workspace=2#edit" });
        const waiting = cancelled.call("wait_ms", { ms: 30000 });
        await delay(150);
        cancelled.lifetime.abort();
        await expect(waiting).rejects.toThrow(/abort|cancel/iu);
      } finally {
        await cancelled.resources.disposeAsync();
      }
      expect((await pages()).map((p) => p.id)).toContain(fresh.targetId);
      const temporary = attempt();
      try {
        options.findChrome.mockClear();
        const isolated = await temporary.call("open_isolated", { url: other, observe: true });
        expect(isolated).toMatchObject({ observation: { snapshot: { tree: expect.stringContaining("Guest") } } });
        await temporary.call("open", { url });
        expect(
          await temporary.call("workflow", {
            js: `const previous = (await tools.browser__tab_list()).tabs.map(t=>t.tabId);
              await tools.browser__click({selector:"#manage"});
              const tab=await tools.browser__wait_for_new_tab({previous});
              return {url:(await tools.browser__get_url()).url,openedTabs:[tab],activeTabId:tab.tabId}`,
          }),
        ).toMatchObject({
          result: { url: base + "/admin", openedTabs: [{ url: base + "/admin" }], activeTabId: expect.any(String) },
        });
        expect(options.findChrome).not.toHaveBeenCalled();
      } finally {
        await temporary.resources.disposeAsync();
      }
    } finally {
      await first.resources.disposeAsync();
      await next.resources.disposeAsync();
      child.kill();
      await exited;
      site.closeAllConnections();
      site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  30000,
);
