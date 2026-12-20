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
      if (req.url === "/diff") {
        res.end(`<button id="edit" onclick="document.querySelector('output').textContent='Done'">Edit</button>
          ${"<button>Row</button>".repeat(35)}<output>Idle</output>`);
        return;
      }
      if (req.url === "/replace") {
        res.end(`<button id="edit">Edit</button><button>Save</button>
          <section id="form"><button disabled>Save</button></section><output>Idle</output>
          <script>
            let saves = 0;
            const edit = document.querySelector("#edit");
            const form = document.querySelector("#form");
            edit.onclick = () => setTimeout(() => {
              const fresh = document.createElement("button");
              fresh.textContent = "Save";
              fresh.onclick = () => document.querySelector("output").textContent = "Saved " + (++saves);
              form.replaceChildren(fresh);
            }, 450);
          </script>`);
        return;
      }
      if (req.url === "/dialog") {
        res.end(`<button id="open">Open</button><output id="status">Idle</output>
          <script>
            let saves = 0;
            const statusLine = document.querySelector("#status");
            document.querySelector("#open").onclick = () => setTimeout(() => {
              const dialog = document.createElement("dialog");
              dialog.innerHTML = '<button disabled id="confirm">Save</button>';
              document.body.append(dialog);
              dialog.showModal();
              const button = dialog.querySelector("button");
              const cover = document.createElement("div");
              cover.style.cssText = "position:absolute;inset:0;background:gray";
              dialog.append(cover);
              setTimeout(() => {button.disabled = false}, 300);
              setTimeout(() => cover.remove(), 700);
              button.onclick = () => {
                dialog.close();
                const count = ++saves;
                setTimeout(() => {
                  statusLine.textContent = "Saved " + count;
                  location.hash = "done";
                }, 140);
              };
            }, 240);
          </script>`);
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
    const progress: unknown[] = [];
    async function call(name: string, input: Record<string, unknown> = {}) {
      const tool = plugins.manifests.find((item) => item.name === "browser__" + name)?.tool;
      if (!tool?.execute) throw new Error(name);
      const options = {
        reportProgress: (value: unknown) => progress.push(value),
        toolCallId: randomUUID(),
        context: undefined,
        abortSignal: lifetime.signal,
        messages: [],
      };
      const outcome = (await tool.execute(input as never, options)) as {
        status: string;
        data: Record<string, unknown>;
      };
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
      await call("open", { url: url + "diff" });
      const diff = await call("code_mode", {
        js: `const first=await tools.snapshot({full:true,interactive:false});
        await tools.click({selector:"#edit"});
        const next=await tools.snapshot({delta:true,interactive:false});
        return [first.revision===next.baseRevision,next.kind,next.snapshot,next.refs,next.treeChange.deleteCount];`,
      });
      expect(diff.result).toEqual([true, "delta", expect.stringContaining("Done"), {}, 1]);
      expect(JSON.stringify(diff.result)).not.toContain("Row");
      await call("open", { url: url + "replace" });
      await expect(
        call("code_mode", { js: 'await tools.click(await tools.locate({role:"button",name:"Save"}))' }),
      ).rejects.toThrow(/Multiple elements/);
      const replaced = await call("code_mode", {
        js: `await tools.click({selector:"#edit"});
          const target = await tools.locate({role:"button",name:"Save",selector:"#form"});
          await tools.click(target);
          return (await tools.get_text({selector:"output"})).text;`,
      });
      expect(replaced.result).toBe("Saved 1");
      await call("open", { url: url + "dialog" });
      progress.length = 0;
      const dialog = await call("code_mode", {
        js: `await tools.click({selector:"#open"});
          await tools.click({selector:"dialog[open] #confirm"});
          const {text} = await tools.wait_for_change({selector:"#status",previous:"Idle"});
          await tools.wait_for_url({url:"**/dialog#done"});
          return text;`,
      });
      expect(dialog.result).toBe("Saved 1");
      expect(progress).toEqual(
        expect.arrayContaining([
          { progress: 1, message: "等待控件出现" },
          { progress: 1, message: "等待控件启用" },
          { progress: 1, message: "等待遮挡消失" },
          { progress: 2, message: "等待内容更新" },
        ]),
      );
      expect(progress.filter((p) => (p as { message: string }).message === "等待遮挡消失")).toHaveLength(1);
      expect(JSON.stringify(progress)).not.toMatch(/#confirm|Saved|#open/u);
      const changes = await call("code_mode", {
        js: `const first = await tools.snapshot({full:true, interactive:false});
          const next = await tools.snapshot({delta:true, interactive:false});
          const measurements = await tools.read_elements({selectors:["#open","#status"],fields:["box","text","styles"]});
          return [first.snapshot.includes("Saved 1"),next.kind,next.refs, measurements];`,
      });
      expect(changes.result).toMatchObject([
        true,
        "unchanged",
        {},
        [
          { text: "Open", box: { width: expect.any(Number) }, styles: { display: "inline-block" } },
          { text: "Saved 1" },
        ],
      ]);
      await expect(
        call("code_mode", { js: 'await tools.click({selector:"#missing", timeoutMs:150})' }),
      ).rejects.toThrow(/failed/i);
      await expect(
        call("code_mode", { js: 'await Promise.all([tools.get_title(),tools.get_text({selector:"#status"})])' }),
      ).rejects.toThrow(/failed/i);
      expect((await call("get_text", { selector: "#status" })).text).toBe("Saved 1");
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
  30000,
);
