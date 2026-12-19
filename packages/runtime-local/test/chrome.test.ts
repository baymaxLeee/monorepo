import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { browserExtension } from "@repo/browser";
import { expect, it, vi } from "vitest";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { acquireChrome, chromeExecutable as chrome } from "../src/runtime/chrome";

it.runIf(process.platform === "darwin")(
  "accepts only a user-owned Chrome endpoint and releases the lock on failure",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "chrome-endpoint-"));
    const file = join(directory, "DevToolsActivePort");
    try {
      expect(await acquireChrome(directory)).toBeUndefined();
      for (const raw of [
        "0\n/devtools/browser",
        "65536\n/devtools/browser",
        "3030\n/other",
        "1234\n/devtools/browser/secret@remote",
        "1234\n/devtools/browser\nextra",
      ]) {
        await writeFile(file, raw);
        await expect(acquireChrome(directory)).rejects.toThrow(/remote-debugging/u);
        expect(await readFile(file, "utf8")).toBe(raw);
      }
      const other = createServer();
      other.listen(0, "127.0.0.1");
      await once(other, "listening");
      try {
        const address = other.address();
        if (!address || typeof address === "string") throw new Error("No fixture");
        const connected = vi.fn();
        other.on("connection", connected);
        await writeFile(file, address.port + "\n/devtools/browser\n");
        await expect(acquireChrome(directory)).rejects.toThrow(/未找到/u);
        expect(connected).not.toHaveBeenCalled();
      } finally {
        other.close();
      }
      await rm(file);
      await symlink("missing", file);
      await expect(acquireChrome(directory)).rejects.toThrow(/Chrome/u);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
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
      chromeDirectory,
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
      await expect(acquireChrome(chromeDirectory)).rejects.toThrow(/另一项任务/u);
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
        const isolated = await temporary.call("open", { url: other, isolated: true, observe: true });
        expect(isolated).toMatchObject({ observation: { snapshot: { tree: expect.stringContaining("Guest") } } });
        const access = await acquireChrome(chromeDirectory);
        await access?.release();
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
