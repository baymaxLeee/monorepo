import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { PluginManager } from "@repo/runtime-core";
import { expect, it } from "vitest";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { browser, desktop, defaultLocalPlugins } from "../src/runtime/local-plugins";

it.runIf(process.platform === "darwin" && existsSync("/Applications/Google Chrome.app"))(
  "uses the packaged browser and supervisor for an isolated web session",
  async () => {
    const connected = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = createServer((req, res) => {
      if (req.url === "/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
        connected.resolve();
        res.on("close", () => disconnected.resolve());
        return;
      }
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/waiting") {
        res.end('<script>new EventSource("/stream")</script>');
        return;
      }
      if (req.url === "/toggle") {
        res.end('<input hidden id="flag" type="checkbox"><label for="flag">Select all</label>');
        return;
      }
      if (req.url === "/program") {
        res.end(`<input id="query"><select id="lang"><option>en</option><option>zh</option></select>
          <button>Search</button><div id="statusLine"></div>
          <script>
            let count = 0;
            document.querySelector("button").onclick = () => {
              const label = [document.querySelector("#query").value, document.querySelector("#lang").value, ++count].join("-");
              setTimeout(() => document.querySelector("#statusLine").textContent = label, 100);
            };
          </script>`);
        return;
      }
      res.end('<title>Test</title><button onclick="this.textContent=\'Clicked\'">Open</button><input type="file">');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No local server");
    const url = "http://127.0.0.1:" + address.port + "/";
    const workspace = await realpath(await mkdtemp(join(tmpdir(), "browser-fixture-")));
    const sandbox = new LocalBrowserSandbox({
      binary: resolve("dist/agent-browser"),
      supervisor: resolve("dist/supervisor"),
      workspace,
      controlDirectories: [],
      headless: true,
    });
    const lifetime = new AbortController();
    const plugins = await new PluginManager().load(await defaultLocalPlugins(lifetime.signal), {
      signal: lifetime.signal,
      extensions: [
        browser.mount(sandbox),
        desktop.mount({
          async start() {
            throw new Error("Unexpected Mac operation");
          },
        }),
      ],
    });
    async function call(name: string, input: Record<string, unknown> = {}) {
      const tool = plugins.manifests.find((item) => item.name === "browser__" + name)?.tool;
      if (!tool?.execute) throw new Error(name);
      const outcome = (await tool.execute(input as never, {
        toolCallId: randomUUID(),
        context: undefined,
        abortSignal: lifetime.signal,
        messages: [],
      })) as { status: string; data: Record<string, unknown> };
      expect(outcome.status, JSON.stringify(outcome).slice(0, 400)).toBe("completed");
      return outcome.data;
    }
    try {
      await writeFile(join(workspace, "fixture.txt"), "fixture");
      await call("open", { url });
      expect((await call("snapshot")).snapshot).toContain("Open");
      await call("click", { selector: "button" });
      expect((await call("snapshot")).snapshot).toContain("Clicked");
      const persistence = await call("code_mode", {
        js: `const before = (await tools.get_html({selector:"button"})).html;
          await tools.reload();
          const after = (await tools.find({locator:"role",value:"button",name:"Open",action:"text"})).text;
          return {before, after};`,
      });
      expect(persistence.result).toEqual({ before: "Clicked", after: "Open" });
      const shot = await call("screenshot", { path: join(workspace, "escape.png") });
      expect(shot.imageDataUrl).toMatch(/^data:image\/png;base64,iVBOR/u);
      expect(shot).not.toHaveProperty("path");
      expect(existsSync(join(workspace, "escape.png"))).toBe(false);
      await call("upload", { selector: "input", files: ["fixture.txt"] });
      await expect(sandbox.uploadFiles(["/etc/hosts"], lifetime.signal)).rejects.toThrow();
      await call("open", { url: url + "program" });
      const program = await call("code_mode", {
        js: `if (!(await tools.snapshot({})).snapshot.includes("Search")) return false;
          await tools.fill({selector:"#query",text:"Paris"});
          await tools.select({selector:"#lang",values:["zh"]});
          await tools.click({selector:"button",observe:true});
          await tools.wait_for_text({text:"Paris-zh-1",timeoutMs:2000});
          return (await tools.snapshot({interactive:false})).snapshot;`,
      });
      expect(program.steps).toEqual(["snapshot", "fill", "select", "click", "wait_for_text", "snapshot"]);
      expect(program.result).toContain("Paris-zh-1");
      // A timed-out MCP subprocess used to leave a 25s wait in the browser daemon.
      // The next read must be usable immediately, with the original click still applied once.
      for (const [name, input] of [
        ["wait_for_text", { text: "not on this page", timeoutMs: 150 }],
        [
          "code_mode",
          {
            js: 'await tools.wait_for_selector({selector:"#missing",timeoutMs:150}); await tools.click({selector:"button"})',
          },
        ],
      ] as const) {
        await expect(call(name, input)).rejects.toThrow(/failed/i);
        const start = performance.now();
        expect((await call("snapshot", { interactive: false })).snapshot).toContain("Paris-zh-1");
        expect(performance.now() - start).toBeLessThan(2000);
      }
      const inspection = await call("code_mode", {
        js: `const {refs} = await tools.snapshot({});
          const id = Object.keys(refs).find(id => refs[id].name === "Search");
          if (!id) return null;
          const selector = "@" + id;
          const {width} = await tools.get_box({selector});
          const {styles} = await tools.get_styles({selector});
          return {
            width, display: styles.display,
            count: (await tools.get_count({selector:"button"})).count,
            text: (await tools.get_text({selector})).text,
            id: (await tools.get_attr({selector:"select",name:"id"})).value,
          };`,
      });
      expect(inspection.steps).toEqual(["snapshot", "get_box", "get_styles", "get_count", "get_text", "get_attr"]);
      expect(inspection.result).toMatchObject({ count: 1, text: "Search", id: "lang", display: "inline-block" });
      expect((inspection.result as { width: number }).width).toBeGreaterThan(0);
      await call("open", { url: url + "toggle" });
      const checks = await call("code_mode", {
        js: `const visible = (await tools.is_visible({selector:"#flag"})).visible;
          const states = [];
          for (let i=0; i<2; i++) {
            await tools.click({selector:"label[for=flag]"});
            states.push((await tools.is_checked({selector:"#flag"})).checked);
          }
          await tools.check({selector:"#flag"});
          states.push((await tools.is_checked({selector:"#flag"})).checked);
          await tools.uncheck({selector:"#flag"});
          states.push((await tools.is_checked({selector:"#flag"})).checked);
          return {visible, states};`,
      });
      expect(checks.result).toEqual({ visible: false, states: [true, false, true, false] });
      await call("close");
      await call("open", { url: url + "waiting" });
      await connected.promise;
      const pending = call("wait_ms", { ms: 30000 });
      await delay(250);
      lifetime.abort();
      await expect(pending).rejects.toThrow(/abort|cancel/iu);
      await plugins.dispose();
      // The browser must actually disappear, even while its command queue is blocked.
      await disconnected.promise;
    } finally {
      server.closeAllConnections();
      server.close();
      await plugins.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  },
  15000,
);
