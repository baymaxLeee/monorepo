import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile, readFile, realpath, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import type { LocalSessionPage, LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { holdRuntimeDirectory } from "@repo/runtime-local/home";
import { expect, it } from "vitest";

const bundle = join(import.meta.dirname, "../dist");
it.skipIf(process.platform !== "darwin")(
  "edits a live session from a real terminal, answers a questionnaire and explicitly approves one command",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "terminal-test-"));
    const home = join(root, "home");
    const workspace = join(root, "项目 with spaces");
    await mkdir(workspace);
    await symlink("/usr/bin/true", join(root, "open"));
    await symlink(join(bundle, "comer"), join(root, "comer"));
    const inner = join(workspace, "业务 note.md"),
      outside = join(root, "外部资料.md"),
      image = join(workspace, "出行 截图.png");
    await writeFile(inner, "in project");
    await writeFile(outside, "explicit import");
    await writeFile(
      image,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const user = { id: "user", activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" } };
    const expiresAt = "2099-01-01T00:00:00Z";
    const release = Promise.withResolvers<void>();
    const finishQueued = Promise.withResolvers<void>();
    const finishBackground = Promise.withResolvers<void>();
    const cancelled: number[] = [];
    let rejectHandshake = false;
    const prompts: string[] = [];
    let modelIds = ["disabled", "image", "other", "base"];
    let defaultId: string | undefined = "base";
    let listRequests = 0;
    const startupCatalog = Promise.withResolvers<void>();
    let holdCatalog: Promise<void> | undefined = startupCatalog.promise;
    const tool = (toolName: string, input: unknown) => ({
      type: "function_call",
      status: "completed",
      id: "fc_" + toolName,
      call_id: "call-" + toolName,
      name: toolName,
      arguments: JSON.stringify(input),
    });
    let challenge = "",
      redirect = "";
    let rotations = 0,
      rejectAccess = false;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const json = (data: unknown) => res.end(JSON.stringify(data));
      if (url.pathname === "/api/iam-server/login/native") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { code, code_verifier: verifier, client_id, grant_type, redirect_uri } = JSON.parse(body);
        expect({ client_id, grant_type, redirect_uri }).toEqual({
          client_id: "comer",
          grant_type: "authorization_code",
          redirect_uri: redirect,
        });
        expect(verifier).toHaveLength(86);
        if (code !== "a".repeat(43) || createHash("sha256").update(verifier).digest("base64url") !== challenge)
          return res.writeHead(401).end();
        res.setHeader("Set-Cookie", "refresh_token=private-pass0; HttpOnly");
        return json({ user, accessToken: "test", expiresAt });
      }
      if (url.pathname === "/api/iam-server/refresh") {
        if (req.headers.cookie !== "refresh_token=private-pass" + rotations) return res.writeHead(401).end();
        res.setHeader("Set-Cookie", "refresh_token=private-pass" + ++rotations + "; HttpOnly");
        return json({ user, accessToken: "renewed", expiresAt });
      }
      if (url.pathname === "/api/iam-server/me") return rejectHandshake ? res.writeHead(503).end() : json(user);
      if (url.pathname === "/api/ai-gateway-server/providers") {
        if (rejectAccess && req.headers.authorization === "Bearer test") return res.writeHead(401).end();
        if (req.headers.authorization !== (rejectAccess ? "Bearer renewed" : "Bearer test"))
          return res.writeHead(403).end();
        listRequests++;
        await holdCatalog;
        return json(
          modelIds.map((id) => ({
            id,
            model: "Model " + id,
            context_window_k: id === "image" ? null : id === "base" ? 500 : 125,
            provider_kind: id === "image" ? "image" : "chat",
            is_enabled: id !== "disabled",
            is_default: id === defaultId,
          })),
        );
      }
      if (/^\/api\/ai-gateway-server\/models\/[^/]+$/.test(url.pathname)) {
        const providerId = url.pathname.split("/").at(-1);
        return json({
          providerId,
          model: "Model " + providerId,
          binding: "a".repeat(64),
          supportsImageInput: true,
          contextWindow: 100000,
          maxOutputTokens: 4096,
        });
      }
      if (url.pathname.endsWith("/responses")) {
        let body = "";
        for await (const chunk of req) body += chunk;
        prompts.push(JSON.stringify(JSON.parse(body).input));
        res.setHeader("content-type", "text/event-stream");
        const send = (part: unknown) => res.write("data: " + JSON.stringify(part) + "\n\n");
        const item = { type: "message", role: "assistant", id: "msg" };
        const call = (item: ReturnType<typeof tool>) => {
          send({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
          send({
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: item.id,
            delta: item.arguments,
          });
          send({ type: "response.output_item.done", output_index: 0, item });
        };
        if (prompts.length === 1) {
          send({ type: "response.output_item.added", output_index: 0, item });
          send({
            type: "response.output_text.delta",
            item_id: "msg",
            output_index: 0,
            content_index: 0,
            delta: "## 进度\n\n**正在",
          });
          send({
            type: "response.output_text.delta",
            item_id: "msg",
            output_index: 0,
            content_index: 0,
            delta: "检查文件**，目标是 `notes.md`",
          });
          await release.promise;
          send({ type: "response.output_item.done", output_index: 0, item });
        } else if (prompts.length === 2) {
          call(
            tool("ask_user", {
              questions: ["region", "label"].map((id) => ({
                id,
                header: id,
                question: "请选择 " + id,
                options: [{ label: "choice-" + id, description: "option" }],
              })),
            }),
          );
        } else if (prompts.length === 3) {
          call(tool("bash", { command: "printf x >> approved.txt", sandbox_permissions: "require_escalated" }));
        } else if (prompts.length === 4) {
          call(
            tool("request_permissions", { permissions: { file_system: { read: [outside] } }, reason: "读取测试资料" }),
          );
        } else if (prompts.length > 7) {
          const turn = prompts.length;
          res.on("close", () => {
            if (!res.writableEnded) cancelled.push(turn);
          });
          send({ type: "response.output_item.added", output_index: 0, item });
          const delta = (text: string) =>
            send({
              type: "response.output_text.delta",
              item_id: "msg",
              output_index: 0,
              content_index: 0,
              delta: text,
            });
          delta("执行中 " + turn);
          await Promise.race([finishBackground.promise, once(res, "close")]);
          if (res.destroyed) return;
          delta("后台完成");
          send({ type: "response.output_item.done", output_index: 0, item });
        } else {
          send({ type: "response.output_item.added", output_index: 0, item });
          send({
            type: "response.output_text.delta",
            item_id: "msg",
            output_index: 0,
            content_index: 0,
            delta: prompts.length === 6 ? "等待队列" : prompts.length === 7 ? "排队回复已完成" : "执行完毕",
          });
          if (prompts.length === 6) await finishQueued.promise;
          send({ type: "response.output_item.done", output_index: 0, item });
        }
        send({
          type: "response.completed",
          response: {
            id: "r",
            model: "fixture",
            status: "completed",
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        });
        return res.end();
      }
      return res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const editor = join(root, "edit.sh");
    await writeFile(editor, 'printf "%s" "$1" > "$0.path"\nif [ -s "$1" ]; then exit 1; fi\nprintf "外部草稿" > "$1"');
    const openTerminal = (...args: string[]) =>
      spawn(
        "python3",
        [
          "-c",
          `import os, select, subprocess, sys
master, slave = os.openpty()
import fcntl, termios, struct
fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack("HHHH",30,100,0,0))
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
try:
    while True:
        ready, _, _ = select.select([master, 0], [], [])
        if master in ready:
            data = os.read(master, 4096)
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 4096)
            if not data:
                break
            os.write(master, data)
finally:
    os.close(master)
sys.exit(child.wait())`,
          "comer",
          ...args,
        ],
        {
          cwd: workspace,
          env: {
            EDITOR: "/bin/sh " + editor,
            COMER_HOME: home,
            COMER_PLATFORM_URL: origin,
            LANG: "zh_CN.UTF-8",
            PATH: root + ":" + process.env.PATH,
            TERM: "xterm-256color",
          },
          timeout: 35000,
        },
      );
    let terminal = openTerminal();
    const finished = once(terminal, "close");
    let screen = "",
      offset = 0;
    function record() {
      terminal.stdout.setEncoding("utf8").on("data", (value) => {
        screen += value;
      });
      terminal.stderr.setEncoding("utf8").on("data", (value) => {
        screen += value;
      });
    }
    record();
    const enter = (text = "") => {
      terminal.stdin.write(text + "\r");
    };
    const wait = async (text: string) => {
      await expect
        .poll(() => stripVTControlCharacters(screen.slice(offset)).includes(text), { timeout: 6000, interval: 25 })
        .toBe(true)
        .catch(() => {
          throw new Error(
            "Missing " +
              text +
              " (exit " +
              (terminal.signalCode ?? terminal.exitCode) +
              ") in terminal output " +
              screen.slice(-1250),
          );
        });
      offset = screen.length;
    };
    let peer: LocalClient | undefined;
    try {
      await wait("/oauth/authorize?");
      const params = new URL(screen.match(/http:\/\/[^\s]+\/oauth\/authorize\?[^\s]+/)![0]).searchParams;
      challenge = params.get("code_challenge")!;
      redirect = params.get("redirect_uri")!;
      expect(params.get("code_challenge_method")).toBe("S256");
      expect(params.get("response_type")).toBe("code");
      expect(params.get("state")).toHaveLength(43);
      expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
      const callback = redirect + "?code=" + "a".repeat(43) + "&state=";
      expect((await fetch(callback + "wrong")).status).toBe(400);
      expect((await fetch(callback + params.get("state"))).ok).toBe(true);
      await wait("Context 0% used");
      expect(screen).not.toContain("Model base");
      startupCatalog.resolve();
      holdCatalog = undefined;
      await wait("Model base medium • Request approval • Context 512k 0% used");
      const titles = () => [...screen.matchAll(/\x1b\]0;([^\x07]*)\x07/g)].map((match) => match[1]!);
      expect(titles().at(-1)).toBe("comer | 项目 with spaces");
      await expect(realpath(join(home, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(listRequests).toBe(1);
      expect(screen).not.toContain("Only showing models from configured providers");
      expect(stripVTControlCharacters(screen)).toContain("comer v");
      expect(screen).toContain("\x1b[?1049h");
      expect(screen).toContain("\x1b[?1006h");
      // Reply as a terminal that supports the program status protocol.
      const statusQuery = "\x1b]7501;?\x1b\\";
      expect(screen).toContain(statusQuery);
      terminal.stdin.write(statusQuery + "\x1b[?62;22c");
      // Provide OSC palette information so system colors can include message and tool backgrounds.
      terminal.stdin.write("\x1b]10;rgb:ffff/ffff/ffff\x07\x1b]11;rgb:1818/1818/1818\x07\x1b[?62;22c");
      expect(screen).not.toMatch(/private-pass|Model disabled|Model image/);
      enter("先读 @./不存在.md");
      await wait("Attachment not found");
      expect(stripVTControlCharacters(screen)).toContain("comer v");
      expect(screen).toContain("escape");
      expect(screen).not.toContain("ENOENT");
      expect(screen).toContain("先读 @./不存在.md");
      expect(prompts).toHaveLength(0);
      terminal.stdin.write("\x15");
      terminal.stdin.write("/");
      await wait("Select model (opens selector UI)");
      expect(screen).toContain("Set thinking level");
      terminal.stdin.write("\x1b");
      await wait("─");
      terminal.stdin.write("mo");
      await wait("Select model (opens selector UI)");
      enter();
      await wait("Model other");
      enter("\x1b[A");
      await wait("Model other medium • Request approval • Context 128k 0% used");
      terminal.stdin.write("/thin");
      await wait("Set thinking level");
      terminal.stdin.write("\t");
      await wait("/thinking ");
      enter();
      await wait("Thinking Level");
      enter("\x1b[B");
      await wait("─");
      enter("/permissions");
      await wait("Approval mode");
      enter("jj");
      await wait("Enable full access");
      enter();
      await wait("─");
      enter("/permissions");
      await wait("Approval mode");
      enter("j");
      await wait("Auto-review");
      await expect(realpath(join(home, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
      peer = await LocalClient.open(bundle, home, { origin, accessToken: "peer", expiresAt }, () => {});
      expect((await peer.call<LocalSessionPage>("list", {})).items).toHaveLength(0);
      enter("/permissions ask-for-approval");
      await wait("Request approval");
      const drop = (text: string) => "\x1b[200~" + text + "\x1b[201~";
      terminal.stdin.write(drop(image));
      // The quoted absolute path can wrap anywhere in the filename.
      await expect
        .poll(() => stripVTControlCharacters(screen.slice(offset)).replace(/\s/g, ""), { timeout: 6000 })
        .toContain("出行截图.png");
      terminal.stdin.write("\x15");
      terminal.stdin.write(
        "看一下" + drop(inner.replaceAll(" ", "\\ ")) + "再看" + drop("'" + outside + "'") + "最后总结",
      );
      await wait("最后总结");
      expect(prompts).toHaveLength(0);
      enter();
      await wait("正在检查文件");
      // The server is paused. The status line must advance without another stream event.
      await expect
        .poll(() => stripVTControlCharacters(screen), { timeout: 6000 })
        .toMatch(/Working \([1-9]\d*s • esc to interrupt\)/);
      expect(screen).not.toMatch(/附带文件发送|仅发送原文|\*\*正在检查文件\*\*|`notes.md`|## 进度/);
      expect(screen).toContain("notes.md");
      expect(screen).toContain("看一下 [Attachment 业务 note.md] 再看 [Attachment 外部资料.md] 最后总结");
      expect(screen).toContain("\x1b[1m正在检查文件");
      expect(prompts).toHaveLength(1);
      const { items } = await peer.call<LocalSessionPage>("list", {});
      const id = items[0]!.id;
      const get = () => peer!.call<LocalSessionSnapshot>("get", { id });
      expect(await get()).toMatchObject({
        workspace: await realpath(workspace),
        authorizationMode: "ask-for-approval",
        providerId: "other",
        reasoningEffort: "high",
      });
      const active = await get();
      const sessionTitle = active.title + " | 项目 with spaces";
      expect(active.title).toContain("看一下");
      const animated = titles().filter((title) => title.endsWith(" " + sessionTitle));
      expect(new Set(animated).size).toBeGreaterThan(1);
      expect(active.contextUsage?.contextWindow).toBe(100000);
      expect(active.messages[0]?.parts.map((part) => part.type)).toEqual(["text", "file", "text", "file", "text"]);
      const catalog = Promise.withResolvers<void>();
      holdCatalog = catalog.promise;
      const beforeRefresh = listRequests;
      terminal.stdin.write("\x0c");
      await wait("Refreshing models");
      await expect.poll(() => listRequests).toBe(beforeRefresh + 1);
      await peer.call("setModelBinding", { id, providerId: "other", reasoningEffort: "medium" });
      await wait("Settings will apply on the next model call");
      terminal.stdin.write("\x1b");
      await wait("─");
      catalog.resolve();
      holdCatalog = undefined;
      await peer.call("setModelBinding", { id, providerId: "other", reasoningEffort: "high" });
      enter("附加指令-721");
      await wait("Steering:");
      expect((await get()).turnId).toBe(active.turnId);
      release.resolve();
      await wait("请选择 region");
      await expect.poll(() => titles().at(-1)).toBe("[!] Needs input " + sessionTitle);
      expect(prompts[1]).toContain("附加指令-721");
      enter();
      await wait("请选择 label");
      enter("\x1b[B");
      await wait("Enter your answer");
      enter("自定义回答");
      // The tool call can render a frame before its approval prompt.
      await wait("Run outside the sandbox");
      expect(screen).toContain("printf x >> approved.txt");
      expect(screen).toMatch(/\x1b\[48;(?:5|2);/);
      expect(screen).toContain("navigate");
      expect(prompts[2]).toContain("choice-region");
      expect(prompts[2]).toContain("自定义回答");
      const approval = (await get()).interactionBindings.find((item) => item.status === "open" && item.approvalOptions);
      const index = approval!.request.options!.findIndex(
        (item) => item.id === approval!.approvalOptions!.acceptOptionId,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      enter();
      await expect(readFile(join(workspace, "approved.txt"))).rejects.toThrow();
      enter("j".repeat(index + 1));
      await wait("Allow for session");
      terminal.stdin.write("\x1b[B\x1b[B");
      await wait("→ Allow for session");
      enter();
      await wait("执行完毕");
      await expect.poll(() => titles().at(-1)).toBe(sessionTitle);
      expect(stripVTControlCharacters(screen)).not.toContain("交互已处理");
      await expect.poll(() => stripVTControlCharacters(screen)).toMatch(/Took (?:<1|\d+)s/);
      expect((await get()).contextUsage?.contextWindow).toBe(100000);
      expect(prompts[4]?.replaceAll('\\"', '"')).toContain('"scope":"session"');
      expect(await readFile(join(workspace, "approved.txt"), "utf8")).toBe("x");
      expect(prompts).toHaveLength(5);
      enter("/quit");
      expect((await finished)[0]).toBe(0);
      const states = [...screen.matchAll(/\x1b\]7501;state=(\w+):app=comer\x1b\\/g)].map((match) => match[1]);
      expect(states).toContain("working");
      expect(states).toContain("blocked");
      expect(states.at(-1)).toBe("clear");
      expect(titles().at(-1)).toBe("");
      expect(screen).toContain("\x1b[?2004l");
      expect(screen).toContain("comer resume " + id);
      terminal = openTerminal("resume");
      const resumed = once(terminal, "close");
      screen = "";
      offset = 0;
      record();
      await wait("re:<pattern>");
      expect(stripVTControlCharacters(screen)).not.toContain("comer v");
      expect(screen).toContain("\x1b[?1049h");
      terminal.stdin.write(drop(id.slice(-8)));
      await wait(id.slice(-8));
      enter();
      await wait("执行完毕");
      expect(titles()).toEqual([sessionTitle]);
      await expect
        .poll(() => stripVTControlCharacters(screen))
        .toMatch(/Model other high • Request approval • Context 100k used \d+\.\d+% • 项目 with spaces/);
      expect(stripVTControlCharacters(screen)).not.toContain("Context 0% used");
      expect(stripVTControlCharacters(screen)).not.toContain("项目 with spaces • " + active.title);
      terminal.stdin.write("\x1b[102;6u执行完毕");
      await wait("1/1");
      terminal.stdin.write("\x1b");
      await wait("Comer");
      terminal.stdin.write("\x07");
      await wait("外部草稿");
      expect(titles().slice(-2)).toEqual(["", sessionTitle]);
      const tempPath = () => readFile(editor + ".path", "utf8");
      await expect(readFile(await tempPath())).rejects.toMatchObject({ code: "ENOENT" });
      terminal.stdin.write("\x07");
      await wait("Draft preserved");
      await expect(readFile(await tempPath())).rejects.toMatchObject({ code: "ENOENT" });
      terminal.stdin.write("\x03");
      await wait("Press Ctrl+C again to exit");
      enter("/hotkeys");
      await wait("Keyboard Shortcuts");
      terminal.stdin.write("\x1b[1;5F");
      await wait("Edit message in external editor");
      expect(stripVTControlCharacters(screen)).not.toContain("Compaction threshold");
      enter("/session");
      await wait("Compaction threshold  " + (await get()).contextUsage!.autoCompactAt + " tokens");
      expect(stripVTControlCharacters(screen)).not.toMatch(/auto-?compac|\(auto\)|自动压缩/i);
      enter("/settings");
      await wait("Show hardware cursor");
      enter("tui mode");
      await wait("other high • ");
      terminal.stdin.write("\x1b");
      await wait("─");
      expect(screen).toContain("\x1b[?1049l");
      enter("/settings");
      await wait("Show hardware cursor");
      enter("tui mode");
      await wait("other high • ");
      terminal.stdin.write("\x1b");
      await wait("─");
      terminal.stdin.write("保留模型草稿");
      await wait("保留模型草稿");
      expect(stripVTControlCharacters(screen)).toContain("> 保留模型草稿");
      terminal.stdin.write("\x0c");
      await wait("Only showing models from configured providers");
      terminal.stdin.write("\x1b");
      await wait("保留模型草稿");
      terminal.stdin.write("\x15");
      const createSession = async () => {
        const copy = await peer!.call<string>("forkSession", { id, target: active.turnId });
        await peer!.call("setModelBinding", { id: copy, providerId: "base", reasoningEffort: "medium" });
        return { id: copy };
      };
      const disposable = await createSession();
      enter("/resume " + disposable.id);
      await wait("re:<pattern>");
      terminal.stdin.write("\x04");
      await wait("Delete session?");
      enter();
      await wait("Session deleted");
      expect((await peer.call<LocalSessionPage>("list", {})).items.map((item) => item.id)).not.toContain(disposable.id);
      terminal.stdin.write("\x1b");
      await wait("─");
      const stale = await createSession();
      enter("/resume " + stale.id);
      await wait("re:<pattern>");
      await peer.call("remove", stale.id);
      enter();
      await wait("Could not switch sessions");
      expect(titles().at(-1)).toBe(sessionTitle);
      enter("/resume " + id);
      await wait("re:<pattern>");
      terminal.stdin.write("\x1b");
      await wait("─");
      const other = await createSession();
      enter("/resume " + other.id);
      await wait("re:<pattern>");
      enter();
      await wait("Model base medium • ");
      terminal.stdin.write("\x10");
      await wait("Model other");
      terminal.stdin.write("\x1b[Z");
      await wait("other high • ");
      expect(await peer.call("get", { id: other.id })).toMatchObject({ providerId: "other", reasoningEffort: "high" });
      enter("/resume " + id);
      await wait("re:<pattern>");
      terminal.stdin.write("\x10");
      await wait(id.slice(-8));
      enter();
      await wait("other high • ");
      enter("/tree");
      await wait("Session Tree");
      enter();
      await wait("Already at this point");
      enter("/clone");
      await wait("执行完毕");
      enter("/fork");
      await wait("Fork from Message");
      enter();
      await wait("最后总结");
      terminal.stdin.write("\x15");
      enter("/new");
      await wait("Model other high • Request approval • Context 128k 0% used");
      expect(titles().at(-1)).toBe("comer | 项目 with spaces");
      expect(prompts).toHaveLength(5);
      enter("按顺序做第一项");
      await wait("等待队列");
      terminal.stdin.write("完成后再做第二项\x1b[13;3u");
      await wait("Follow-up:");
      expect(prompts).toHaveLength(6);
      finishQueued.resolve();
      await wait("排队回复已完成");
      expect(prompts[6]).toContain("完成后再做第二项");
      enter("/resume " + id);
      await wait("re:<pattern>");
      enter();
      await wait("执行完毕");
      expect(titles().at(-1)).toBe(sessionTitle);
      enter("/quit");
      expect((await resumed)[0]).toBe(0);
      expect(screen.slice(screen.lastIndexOf("comer resume "))).toContain(id);
      expect(screen).toContain("\x1b[?1049l");
      expect(prompts).toHaveLength(7);
      expect(stripVTControlCharacters(screen)).not.toContain("comer v");

      const resume = () => {
        terminal = openTerminal("resume", id);
        screen = "";
        offset = 0;
        record();
        return once(terminal, "close");
      };
      const taskMenu = async () => {
        terminal.stdin.write("\x03");
        await wait("Task is still running");
      };
      const stopped = resume();
      await wait("执行完毕");
      enter("取消以后继续聊天");
      await wait("执行中 8");
      await taskMenu();
      enter();
      await wait("Cancelled");
      expect((await get()).status).toBe("cancelled");
      enter("取消以后退出");
      await wait("执行中 9");
      await taskMenu();
      terminal.stdin.write("3");
      expect((await stopped)[0]).toBe(0);
      expect((await get()).status).toBe("cancelled");
      await expect.poll(() => cancelled).toEqual([8, 9]);

      // A second foreground client would mask an interrupted handoff.
      await peer.close();
      const detached = resume();
      await wait("Cancelled");
      enter("留在后台执行");
      await wait("执行中 10");
      rejectHandshake = true;
      await taskMenu();
      terminal.stdin.write("2");
      await wait("Could not move the task to the background");
      rejectHandshake = false;
      await taskMenu();
      enter("\x1b[B");
      expect((await detached)[0]).toBe(0);
      expect(screen).toContain("Task running in the background");
      expect(screen).toContain("comer resume " + id);
      expect(() => holdRuntimeDirectory(home)).toThrow("占用");
      finishBackground.resolve();
      await expect
        .poll(
          () => {
            try {
              holdRuntimeDirectory(home)();
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 6000 },
        )
        .toBe(true);
      peer = await LocalClient.open(bundle, home, { origin, accessToken: "peer", expiresAt }, () => {});
      const result = await get();
      expect(result.status).toBe("idle");
      expect(JSON.stringify(result.messages.at(-1))).toContain("后台完成");
      expect(prompts).toHaveLength(10);
      expect(cancelled).toEqual([8, 9]);

      // Without a designated default use the first enabled chat model. An explicit
      // provider bypasses discovery entirely.
      defaultId = undefined;
      const requests = listRequests;
      for (const explicit of [false, true]) {
        terminal = openTerminal("chat", "--tui-mode", "regular", ...(explicit ? ["--provider", "base"] : []));
        const exited = once(terminal, "close");
        screen = "";
        offset = 0;
        record();
        await wait(
          explicit
            ? "base medium • Request approval • Context 0% used"
            : "Model other medium • Request approval • Context 128k 0% used",
        );
        expect(listRequests).toBe(requests + 1);
        expect(screen).not.toContain("Only showing models from configured providers");
        enter("/quit");
        expect((await exited)[0]).toBe(0);
      }
      expect(rotations).toBe(0);
      rejectAccess = true;
      modelIds = ["disabled", "image"];
      terminal = openTerminal();
      const failed = once(terminal, "close");
      screen = "";
      offset = 0;
      record();
      await wait("No chat models are enabled for this workspace.");
      expect((await failed)[0]).toBe(1);
      expect(rotations).toBe(1);
      expect(screen).not.toContain("正在打开项目");
      expect(await readFile(join(workspace, "approved.txt"), "utf8")).toBe("x");
    } finally {
      startupCatalog.resolve();
      finishBackground.resolve();
      finishQueued.resolve();
      release.resolve();
      if (terminal.exitCode === null) terminal.kill();
      await peer?.close();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  40000,
);
