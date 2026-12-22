import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, symlink, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { localCatalog } from "@repo/agent-product/local";
import { loadTestPlugins } from "@repo/agent-product/testing";
import { expect, it } from "vitest";

import { LocalBrowserSandbox } from "../src/runtime/browser";
import { defaultLocalPlugins } from "../src/runtime/local-plugins";

it.runIf(process.platform === "darwin" && existsSync("/Applications/Google Chrome.app"))(
  "uses the packaged browser and supervisor for an isolated web session",
  async () => {
    const connected = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    // Advance the dialog only after the browser has actually encountered each wait.
    // Under load a timer can fire before Chrome even dispatches the next command.
    const phases = ["等待控件出现", "等待控件启用", "等待遮挡消失", "等待内容更新"];
    const gates = phases.map(() => Promise.withResolvers<void>());
    const saved = Promise.withResolvers<void>();
    const language = Promise.withResolvers<void>();
    let switches = 0;
    let submissions = 0;
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/phase/")) {
        const gate = gates[Number(req.url.slice("/phase/".length))]!;
        void gate.promise.then(() => res.end());
        return;
      }
      if (req.url === "/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
        connected.resolve();
        res.on("close", () => disconnected.resolve());
        return;
      }
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/save") {
        submissions++;
        void saved.promise.then(() => res.end("Save failed: conflict"));
        return;
      }
      if (req.url === "/editor") {
        res.end(`<input aria-label="Draft"><input type="checkbox" aria-label="Notify"><button>Save</button><output>Editing</output>
          <script>
          document.querySelector("button").onclick = async () => {
            const line = document.querySelector("output");
            line.textContent = "Saving";
            line.textContent = await (await fetch("/save",{method:"POST"})).text();
          };
          </script>`);
        return;
      }
      if (req.url === "/language") {
        switches++;
        void language.promise.then(() => res.end("ja-JP"));
        return;
      }
      if (req.url === "/preferences") {
        res.end(`<!doctype html><html lang="en"><meta charset="UTF-8">
          <button onclick="this.remove(); document.querySelector('section').hidden=false">Settings</button>
          <section hidden>
            <button onclick="this.remove(); document.querySelector('label').hidden=false">Language settings English</button>
            <label hidden><input type="radio" onchange="switchLanguage()">日本語</label>
          </section>
          <script>
          async function switchLanguage() {
            document.querySelector("section").remove();
            const lang = await (await fetch("/language")).text();
            document.documentElement.lang = lang;
            document.body.innerHTML = "<h1>設定</h1>" + "<button>Unrelated</button>".repeat(80);
          }
          </script></html>`);
        return;
      }
      if (req.url === "/inspection") {
        res.end(`<!doctype html><html lang="zh"><meta charset="UTF-8">
          <button onclick="document.documentElement.lang='en'; document.querySelector('main').hidden=false">English</button>
          <main hidden><span>帮助中心</span>
            <button style="width:90px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis"
              onclick="if (confirm('Remove QA?')) { this.remove(); document.querySelector('output').textContent='Removed' }">
              Remove installed plugin
            </button>
          </main><output>Installed</output></html>`);
        return;
      }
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
            document.querySelector("#open").onclick = async () => {
              await fetch("/phase/0");
              const dialog = document.createElement("dialog");
              dialog.innerHTML = '<button disabled id="confirm">Save</button>';
              document.body.append(dialog);
              dialog.showModal();
              const button = dialog.querySelector("button");
              const cover = document.createElement("div");
              cover.style.cssText = "position:absolute;inset:0;background:gray";
              dialog.append(cover);
              button.onclick = async () => {
                dialog.close();
                const count = ++saves;
                statusLine.textContent = "Saving";
                await fetch("/phase/3");
                statusLine.textContent = "Saved " + count;
                location.hash = "done";
              };
              await fetch("/phase/1");
              button.disabled = false;
              await fetch("/phase/2");
              cover.remove();
            };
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
    const snapshot = await defaultLocalPlugins(lifetime.signal);
    const plugins = await loadTestPlugins(snapshot, {
      signal: lifetime.signal,
      extensions: localCatalog.mount(snapshot, {
        browser: sandbox,
        desktop: {
          async publishScreenshot() {
            throw new Error("Unexpected Mac screenshot");
          },
          async start() {
            throw new Error("Unexpected Mac operation");
          },
        },
      }),
    });
    const progress: unknown[] = [];
    async function call(name: string, input: Record<string, unknown> = {}, onProgress?: (message: string) => void) {
      const tool =
        name === "workflow"
          ? plugins.workflow.tool
          : plugins.manifests.find((item) => item.name === "browser__" + name)?.tool;
      if (!tool?.execute) throw new Error(name);
      const options = {
        reportProgress: (value: unknown) => {
          progress.push(value);
          if (value && typeof value === "object" && "message" in value && typeof value.message === "string")
            onProgress?.(value.message);
        },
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
      expect(await call("open", { url })).toMatchObject({
        browserContext: "headless",
        observation: { snapshot: { tree: expect.stringContaining("Open"), refs: expect.any(Object) } },
      });
      // Bypass model validation to exercise the packaged MCP server's own rejection.
      const find = plugins.manifests.find((item) => item.name === "browser__find")!.tool!;
      const invalid = await find.execute!({ locator: "role", name: "Open", action: "click" } as never, {
        toolCallId: randomUUID(),
        context: undefined,
        messages: [],
      });
      expect(invalid).toMatchObject({ error: { message: expect.stringContaining("value must be a string") } });
      expect(await call("find", { locator: "role", value: "button", name: "Open", action: "text" })).toMatchObject({
        text: "Open",
      });
      await call("click", { selector: "button" });
      expect((await call("snapshot")).snapshot).toContain("Clicked");
      const persistence = await call("workflow", {
        js: `const before = (await tools.browser__get_html({selector:"button"})).html;
          await tools.browser__reload();
          const after = (await tools.browser__find({locator:"role",value:"button",name:"Open",action:"text"})).text;
          return {before, after};`,
      });
      expect(persistence.result).toEqual({ before: "Clicked", after: "Open" });
      const shot = await call("screenshot", { path: join(workspace, "escape.png") });
      const [file] = shot.files as { workspace_path: string }[];
      expect(file.workspace_path).toMatch(/^screenshots\/screenshot-[a-f0-9-]+\.png$/u);
      expect(JSON.stringify(shot)).not.toContain("iVBOR");
      const original = await readFile(join(workspace, file.workspace_path));
      expect(original.toString("base64")).toMatch(/^iVBOR/u);
      expect(shot).not.toHaveProperty("path");
      expect(existsSync(join(workspace, "escape.png"))).toBe(false);
      await call("upload", { selector: "input", files: ["fixture.txt"] });
      await expect(sandbox.uploadFiles(["/etc/hosts"], lifetime.signal)).rejects.toThrow();
      await call("open", { url: url + "program" });
      const program = await call("workflow", {
        js: `if (!(await tools.browser__snapshot({})).snapshot.includes("Search")) return false;
          await tools.browser__fill({selector:"#query",text:"Paris"});
          await tools.browser__select({selector:"#lang",values:["zh"]});
          await tools.browser__click({selector:"button",observe:true});
          try {
            await tools.browser__wait_ms({ms:200});
          } catch (error) {
            if (error.name !== "ToolError" || !error.message.includes("browser__wait_ms")) throw error;
            await tools.browser__wait_for_text({text:"Paris-zh-1",timeoutMs:2000});
          }
          return (await tools.browser__snapshot({interactive:false})).snapshot;`,
      });
      expect(program.steps).toEqual([
        "browser__snapshot",
        "browser__fill",
        "browser__select",
        "browser__click",
        "browser__wait_for_text",
        "browser__snapshot",
      ]);
      expect(program.result).toContain("Paris-zh-1");
      // A timed-out MCP subprocess used to leave a 25s wait in the browser daemon.
      // The next read must be usable immediately, with the original click still applied once.
      for (const [name, input] of [
        ["wait_for_text", { text: "not on this page", timeoutMs: 150 }],
        [
          "workflow",
          {
            js: 'await tools.browser__wait_for_selector({selector:"#missing",timeoutMs:150}); await tools.browser__click({selector:"button"})',
          },
        ],
      ] as const) {
        await expect(call(name, input)).rejects.toThrow(/failed/i);
        const start = performance.now();
        expect((await call("snapshot", { interactive: false })).snapshot).toContain("Paris-zh-1");
        expect(performance.now() - start).toBeLessThan(2000);
      }
      const inspection = await call("workflow", {
        js: `const {refs} = await tools.browser__snapshot({});
          const id = Object.keys(refs).find(id => refs[id].name === "Search");
          if (!id) return null;
          const selector = "@" + id;
          const {width} = await tools.browser__get_box({selector});
          const {styles} = await tools.browser__get_styles({selector});
          return {
            width, display: styles.display,
            count: (await tools.browser__get_count({selector:"button"})).count,
            text: (await tools.browser__get_text({selector})).text,
            id: (await tools.browser__get_attr({selector:"select",name:"id"})).value,
          };`,
      });
      expect(inspection.steps).toEqual([
        "browser__snapshot",
        "browser__get_box",
        "browser__get_styles",
        "browser__get_count",
        "browser__get_text",
        "browser__get_attr",
      ]);
      expect(inspection.result).toMatchObject({ count: 1, text: "Search", id: "lang", display: "inline-block" });
      expect((inspection.result as { width: number }).width).toBeGreaterThan(0);
      const editor = url + "editor";
      await call("open", { url: editor });
      await call("workflow", {
        js: `await tools.browser__fill({selector:"input:first-of-type",text:"draft-42"});
        await tools.browser__check({selector:"input[type=checkbox]"})`,
      });
      await call("open", { url: url + "toggle" });
      const draft = await call("open", { url: editor });
      expect(draft).toMatchObject({
        reusedTab: true,
        observation: { snapshot: { tree: expect.stringContaining("draft-42") } },
      });
      const verified = await call(
        "workflow",
        {
          js: `const [draft,notify] = await tools.browser__read_elements({selectors:["input:first-of-type","input[type=checkbox]"],fields:["value","checked"]});
          if(draft?.value !== "draft-42" || !notify?.checked) return {draft,notify};
          await tools.browser__click({selector:"button"}); return await tools.browser__wait_for_view({pending:["Saving"]})`,
        },
        (message) => {
          if (message === "等待内容更新") saved.resolve();
        },
      );
      expect(verified.result).toMatchObject({ snapshot: expect.stringContaining("Save failed: conflict") });
      expect(verified.steps).toEqual(["browser__read_elements", "browser__click", "browser__wait_for_view"]);
      expect(submissions).toBe(1);
      expect(await call("open", { url: url + "toggle" })).toMatchObject({ reusedTab: true });
      const checks = await call("workflow", {
        js: `const visible = (await tools.browser__is_visible({selector:"#flag"})).visible;
          const states = [];
          for (let i=0; i<2; i++) {
            await tools.browser__click({selector:"label[for=flag]"});
            states.push((await tools.browser__is_checked({selector:"#flag"})).checked);
          }
          await tools.browser__check({selector:"#flag"});
          states.push((await tools.browser__is_checked({selector:"#flag"})).checked);
          await tools.browser__uncheck({selector:"#flag"});
          states.push((await tools.browser__is_checked({selector:"#flag"})).checked);
          return {visible, states};`,
      });
      expect(checks.result).toEqual({ visible: false, states: [true, false, true, false] });
      await call("open", { url: url + "diff" });
      const diff = await call("workflow", {
        js: `const first=await tools.browser__snapshot({full:true,interactive:false});
        await tools.browser__click({selector:"#edit"});
        const next=await tools.browser__snapshot({delta:true,interactive:false});
        return [first.revision===next.baseRevision,next.kind,next.snapshot,next.refs,next.treeChange.deleteCount];`,
      });
      expect(diff.result).toEqual([true, "delta", expect.stringContaining("Done"), {}, 1]);
      expect(JSON.stringify(diff.result)).not.toContain("Row");
      await call("open", { url: url + "replace" });
      await expect(
        call("workflow", {
          js: 'await tools.browser__click(await tools.browser__locate({role:"button",name:"Save"}))',
        }),
      ).rejects.toThrow(/Multiple elements/);
      const replaced = await call("workflow", {
        js: `await tools.browser__click({selector:"#edit"});
          const target = await tools.browser__locate({role:"button",name:"Save",selector:"#form"});
          await tools.browser__click(target);
          return (await tools.browser__get_text({selector:"output"})).text;`,
      });
      expect(replaced.result).toBe("Saved 1");
      await call("open", { url: url + "dialog" });
      progress.length = 0;
      const dialog = await call(
        "workflow",
        {
          js: `await tools.browser__click({selector:"#open"});
          await tools.browser__click({selector:"dialog[open] #confirm"});
          const {text} = await tools.browser__wait_for_change({selector:"#status",previous:"Idle",pending:["Saving"]});
          await tools.browser__wait_for_url({url:"**/dialog#done"});
          return text;`,
        },
        (message) => gates[phases.indexOf(message)]?.resolve(),
      );
      expect(dialog.result).toBe("Saved 1");
      expect(progress).toEqual(
        expect.arrayContaining([
          { message: "等待控件出现" },
          { message: "等待控件启用" },
          { message: "等待遮挡消失" },
          { message: "等待内容更新" },
        ]),
      );
      expect(progress.filter((p) => (p as { message: string }).message === "等待遮挡消失")).toHaveLength(1);
      expect(JSON.stringify(progress)).not.toMatch(/#confirm|Saved|#open/u);
      const changes = await call("workflow", {
        js: `const first = await tools.browser__snapshot({full:true, interactive:false});
          const next = await tools.browser__snapshot({delta:true, interactive:false});
          const measurements = await tools.browser__read_elements({selectors:["#open","#status"],fields:["box","text","styles"]});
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
        call("workflow", { js: 'await tools.browser__click({selector:"#missing", timeoutMs:150})' }),
      ).rejects.toThrow(/failed/i);
      expect(
        await call("workflow", {
          js: 'return await Promise.all([tools.browser__get_title(),tools.browser__get_text({selector:"#status"})])',
        }),
      ).toMatchObject({ result: [expect.any(Object), { text: "Saved 1" }] });
      expect((await call("get_text", { selector: "#status" })).text).toBe("Saved 1");
      await call("open", { url: url + "preferences" });
      const load = plugins.manifests.find((item) => item.name === "load_skill")!.tool!;
      const result = await load.execute!({ name: "doubaowork-i18n@builtin:i18n-inspect" } as never, {
        toolCallId: randomUUID(),
        messages: [],
        context: undefined,
        abortSignal: lifetime.signal,
      });
      const skill = (result as { data: { instructions: string } }).data.instructions;
      const js = [...skill.matchAll(/```js\n([\s\S]*?)\n```/gu)].find(([, body]) =>
        body?.includes("tools.browser__locate("),
      )?.[1];
      expect(js).toBeTruthy();
      const switched = await call("workflow", { js }, (message) => {
        if (message === "等待页面更新") language.resolve();
      });
      expect(switches).toBe(1);
      expect(switched.steps).toEqual([
        "browser__locate",
        "browser__click",
        "browser__locate",
        "browser__click",
        "browser__locate",
        "browser__click",
        "browser__wait_for_selector",
        "browser__get_attr",
        "browser__inspect_view",
      ]);
      expect(switched.result).toMatchObject({ lang: "ja-JP", headings: [{ name: "設定" }] });
      expect(JSON.stringify(switched.result)).not.toContain("Unrelated");
      await call("open", { url: url + "inspection" });
      const audit = await call("workflow", {
        js: `const viewport=await tools.browser__set_viewport({width:390,height:844});
          const entry=await tools.browser__inspect_view();
          await tools.browser__click({selector:entry.elements.find(el=>el.name==="English").selector});
          const view=await tools.browser__inspect_view({measure:true});
          return {width:viewport.width,view};`,
      });
      expect(audit.result).toMatchObject({
        width: 390,
        view: {
          snapshot: expect.stringContaining("帮助中心"),
          elements: expect.arrayContaining([
            expect.objectContaining({
              name: "Remove installed plugin",
              box: expect.objectContaining({ width: 90 }),
              styles: expect.objectContaining({ "text-overflow": "ellipsis" }),
            }),
          ]),
        },
      });
      const evidence = await call("screenshot", { review: true });
      const screenshot = plugins.manifests.find((item) => item.name === "browser__screenshot")!.tool;
      const [review] = evidence.files as { workspace_path: string }[];
      expect(review.workspace_path).not.toEqual(file.workspace_path);
      const pixels = await readFile(join(workspace, review.workspace_path));
      expect(screenshot?.metadata?.agent).toMatchObject({ uiKind: "artifact", effect: "add" });
      expect(JSON.stringify(evidence)).not.toContain("iVBOR");
      const model = await screenshot!.toModelOutput!({
        toolCallId: "review",
        input: { review: true },
        output: { status: "completed", data: evidence },
      });
      expect(model).toMatchObject({
        type: "content",
        value: [
          { type: "text", text: expect.stringContaining("AGENT_BROWSER_PAGE_CONTENT") },
          {
            type: "file",
            mediaType: "image/png",
            data: { type: "data", data: pixels.toString("base64") },
          },
        ],
      });
      for (const accept of [false, true]) {
        const opened = await call("workflow", {
          js: `await tools.browser__click(await tools.browser__locate({role:"button",name:"Remove installed plugin"}));
            return await tools.browser__dialog_status();`,
        });
        expect(opened.result).toEqual({ hasDialog: true, type: "confirm", message: "Remove QA?" });
        const updated = await call("workflow", {
          js: `await tools.browser__respond_dialog({message:"Remove QA?",accept:${accept}});
            return (await tools.browser__inspect_view()).snapshot;`,
        });
        expect(updated.result).toContain(accept ? "Removed" : "Installed");
      }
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
      expect(await readFile(join(workspace, file.workspace_path))).toEqual(original);
      expect(await readdir(join(workspace, "screenshots"))).toHaveLength(2);
    } finally {
      server.closeAllConnections();
      server.close();
      await plugins.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  },
  30000,
);

it("publishes captures exclusively inside the workspace and leaves no partial file", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "capture-test-")));
  const sandbox = new LocalBrowserSandbox({
    workspace,
    controlDirectories: [],
    binary: "unused",
    supervisor: "unused",
  });
  const input = { filename: "test.png", toolCallId: "capture", bytes: Buffer.from("first") };
  const directory = join(workspace, "screenshots");
  const signal = new AbortController().signal;
  try {
    await symlink(tmpdir(), directory);
    await expect(sandbox.publishScreenshot(input, signal)).rejects.toThrow(/symlink/);
    await rm(directory);
    await expect(sandbox.publishScreenshot({ ...input, filename: "../test.png" }, signal)).rejects.toThrow();
    await expect(sandbox.publishScreenshot(input, AbortSignal.abort())).rejects.toThrow();
    const file = await sandbox.publishScreenshot(input, signal);
    expect(file).toMatchObject({ workspace_path: "screenshots/test.png", media_type: "image/png" });
    await expect(sandbox.publishScreenshot({ ...input, bytes: Buffer.from("second") }, signal)).rejects.toThrow();
    expect(await readFile(join(workspace, file.workspace_path))).toEqual(input.bytes);
    expect(await readdir(directory)).toEqual(["test.png"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
