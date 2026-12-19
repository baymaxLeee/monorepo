import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { browserExtension } from "@repo/browser";
import { expect, it, vi } from "vitest";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { acquireChrome, chromeExecutable as chrome, findUserChrome } from "../src/runtime/chrome";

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
      const open = () => tool.execute({ url: "https://example.invalid/" }, session, lifetime.signal);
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
        res.end(`<input value="original"><button>Check draft</button><script>
          localStorage.setItem("user","local");
          const input = document.querySelector("input");
          input.oninput = () => sessionStorage.setItem("draft", input.value);
          document.querySelector("button").onclick = function () {
            this.textContent = "Draft " + sessionStorage.getItem("draft");
          };
          document.title="ready";
        </script>`);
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
      const session = browserExtension.activate(new LocalBrowserSandbox(options), resources, lifetime.signal);
      return {
        resources,
        lifetime,
        async call(name: string, input: Record<string, unknown> = {}) {
          const tool = browserExtension.tools.find((tool) => tool.name === name)!;
          return tool.execute(input, session, lifetime.signal) as Promise<Record<string, unknown>>;
        },
      };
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
      await expect(first.call("open", { url, isolated: true })).rejects.toThrow(/Close/u);
      await first.call("code_mode", { js: 'await tools.fill({selector:"input", text:"unsaved"})' });
      await first.call("close");
      await first.resources.disposeAsync();
      expect(await pages()).toHaveLength(initial.length);

      const resumed = await next.call("open", { url, observe: true });
      expect(resumed).toMatchObject({
        targetId: target.id,
        observation: { snapshot: { tree: expect.stringContaining("unsaved") } },
      });
      expect(
        await next.call("code_mode", {
          js: 'await tools.click({selector:"button"}); return (await tools.get_text({selector:"button"})).text',
        }),
      ).toMatchObject({ result: "Draft unsaved" });
      expect(loads).toBe(1);
      expect(await next.call("read", { url })).toMatchObject({ reusedTab: true, browserContext: "chrome" });
      const fresh = await next.call("open", { url: base + "/app?workspace=2#edit", observe: true });
      expect(fresh).toMatchObject({ observation: { snapshot: { tree: expect.stringContaining("Signed in local") } } });
      expect(await pages()).toHaveLength(initial.length + 1);
      await next.call("open", { url });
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
        const isolated = await temporary.call("open", { url: other, isolated: true, observe: true });
        expect(isolated).toMatchObject({ observation: { snapshot: { tree: expect.stringContaining("Guest") } } });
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
