import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile, readFile, realpath, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LocalSessionPage, LocalSessionSnapshot } from "@repo/local-agent-runtime/bridge";
import { LocalClient } from "@repo/local-agent-runtime/client";
import { expect, it } from "vitest";

const bundle = join(import.meta.dirname, "../dist");
it.skipIf(process.platform !== "darwin")(
  "edits a live session from a real terminal, answers a questionnaire and explicitly approves one command",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "terminal-test-"));
    const home = join(root, "home");
    const workspace = join(root, "项目 with spaces");
    await mkdir(workspace);
    await symlink(join(bundle, "baymax"), join(root, "baymax"));
    const inner = join(workspace, "业务 note.md"),
      outside = join(root, "外部资料.md");
    await writeFile(inner, "in project");
    await writeFile(outside, "explicit import");
    const user = { id: "user", activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" } };
    const expiresAt = "2099-01-01T00:00:00Z";
    const release = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const tool = (toolName: string, input: unknown) => ({
      type: "tool-call",
      toolCallId: "call-" + toolName,
      toolName,
      input: JSON.stringify(input),
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const json = (data: unknown) => res.end(JSON.stringify(data));
      if (url.pathname === "/api/iam-server/login") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { account, password } = JSON.parse(body);
        if (account !== "user" || password !== "private-pass") return res.writeHead(401).end();
        return json({ user, accessToken: "test", expiresAt });
      }
      if (url.pathname === "/api/iam-server/me") return json(user);
      if (url.pathname === "/api/ai-gateway-server/providers") {
        if (req.headers.authorization !== "Bearer test") return res.writeHead(403).end();
        return json(
          ["base", "other", "disabled", "image"].map((id) => ({
            id,
            model: "Model " + id,
            provider_kind: id === "image" ? "image" : "chat",
            is_enabled: id !== "disabled",
            is_default: id === "base",
          })),
        );
      }
      if (url.pathname.endsWith("/config")) {
        const providerId = url.searchParams.get("provider_id");
        return json({
          providerId,
          providerName: "test",
          reasoningEffort: url.searchParams.get("reasoning_effort"),
          model: "Model " + providerId,
          instructions: "",
          contextWindow: 100000,
          maxOutputTokens: 4096,
        });
      }
      if (url.pathname.endsWith("/plugins/resolve"))
        return json({
          schemaVersion: 1,
          snapshotId: "empty",
          snapshotDigest: "sha256:" + "0".repeat(64),
          workspaceRevision: 1,
          tenantId: "test",
          workspaceId: "workspace",
          resolvedAt: "2026-01-01T00:00:00.000Z",
          plugins: [],
          connectionGrants: [],
        });
      if (url.pathname.endsWith("/stream")) {
        let body = "";
        for await (const chunk of req) body += chunk;
        prompts.push(JSON.stringify(JSON.parse(body).options.prompt));
        res.setHeader("content-type", "application/x-ndjson");
        const send = (part: unknown) => res.write(JSON.stringify(part) + "\n");
        send({ type: "stream-start", warnings: [] });
        if (prompts.length === 1) {
          send({ type: "text-start", id: "initial" });
          send({ type: "text-delta", id: "initial", delta: "## 进度\n\n**正在" });
          send({ type: "text-delta", id: "initial", delta: "检查文件**，目标是 `notes.md`" });
          await release.promise;
          send({ type: "text-end", id: "initial" });
        } else if (prompts.length === 2) {
          send(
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
          send(tool("bash", { command: "printf x >> approved.txt", sandbox_permissions: "require_escalated" }));
        } else {
          send({ type: "text-start", id: "final" });
          send({ type: "text-delta", id: "final", delta: "执行完毕" });
          send({ type: "text-end", id: "final" });
        }
        send({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
        });
        return res.end();
      }
      return res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const terminal = spawn(
      "python3",
      [
        "-c",
        `import os, select, subprocess, sys
master, slave = os.openpty()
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
        "baymax",
        "--origin",
        origin,
      ],
      {
        cwd: workspace,
        env: { MONOREPO_AGENT_HOME: home, PATH: root + ":" + process.env.PATH, TERM: "xterm-256color" },
        timeout: 35000,
      },
    );
    const finished = once(terminal, "close");
    let screen = "",
      offset = 0;
    terminal.stdout.setEncoding("utf8").on("data", (value) => {
      screen += value;
    });
    terminal.stderr.setEncoding("utf8").on("data", (value) => {
      screen += value;
    });
    const enter = (text = "") => {
      terminal.stdin.write(text + "\r");
    };
    const wait = async (text: string) => {
      await expect
        .poll(() => screen.slice(offset).includes(text), { timeout: 6000, interval: 25 })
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
      await wait("平台账号");
      enter("user");
      await wait("密码");
      enter("private-pass");
      await wait("选择模型");
      expect(screen).not.toMatch(/private-pass|Model disabled|Model image/);
      enter();
      await wait("/model base");
      terminal.stdin.write("/");
      await wait("切换对话模型");
      expect(screen).toContain("调整推理强度");
      terminal.stdin.write("\x1b");
      await wait("输入消息");
      terminal.stdin.write("mo");
      await wait("切换对话模型");
      enter();
      await wait("Model other");
      enter("\x1b[B");
      await wait("/model other");
      terminal.stdin.write("/eff");
      await wait("调整推理强度");
      terminal.stdin.write("\t");
      await wait("/effort ");
      enter();
      await wait("推理强度");
      enter("\x1b[B");
      await wait("/effort 高");
      enter("/permissions");
      await wait("审批模式");
      enter("3");
      await wait("确认开启完全访问");
      enter();
      await wait("输入消息");
      enter("/permissions");
      await wait("审批模式");
      enter("2");
      await wait("/permissions 帮我批准");
      peer = await LocalClient.open(bundle, home, { origin, accessToken: "peer", expiresAt }, () => {});
      const { items } = await peer.call<LocalSessionPage>("list", {});
      const id = items[0]!.id;
      const get = () => peer!.call<LocalSessionSnapshot>("get", { id });
      expect(await get()).toMatchObject({
        workspace: await realpath(workspace),
        authorizationMode: "risk-based-approval",
        providerId: "other",
        reasoningEffort: "high",
      });
      enter("/permissions ask-for-approval");
      await wait("/permissions 请求批准");
      const drop = (text: string) => "\x1b[200~" + text + "\x1b[201~";
      terminal.stdin.write(
        "看一下" + drop(inner.replaceAll(" ", "\\ ")) + "再看" + drop("'" + outside + "'") + "最后总结",
      );
      await wait("2 个附件");
      expect(prompts).toHaveLength(0);
      enter();
      await wait("正在检查文件");
      expect(screen).not.toMatch(/附带文件发送|仅发送原文|\*\*正在检查文件\*\*|`notes.md`|## 进度/);
      expect(screen).toContain("notes.md");
      expect(screen).toContain("\x1b[36m\x1b[1m› 你");
      expect(screen).toContain("\x1b[32m\x1b[1m● Baymax");
      expect(prompts).toHaveLength(1);
      const active = await get();
      expect(active.messages[0]?.parts.map((part) => part.type)).toEqual(["text", "file", "text", "file", "text"]);
      enter("附加指令-721");
      await wait("追加指令已接纳");
      expect((await get()).turnId).toBe(active.turnId);
      release.resolve();
      await wait("请选择 region");
      expect(prompts[1]).toContain("附加指令-721");
      enter();
      await wait("请选择 label");
      enter("\x1b[B");
      await wait("输入回答");
      enter("自定义回答");
      await wait("printf x >> approved.txt");
      expect(screen).not.toContain('"sandbox_permissions"');
      expect(screen).toContain("\x1b[35m◇ 工具");
      expect(screen).toContain("\x1b[33m\x1b[1m?");
      expect(prompts[2]).toContain("choice-region");
      expect(prompts[2]).toContain("自定义回答");
      const approval = (await get()).interactionBindings.find((item) => item.status === "open" && item.approvalOptions);
      const index = approval!.request.options!.findIndex(
        (item) => item.id === approval!.approvalOptions!.acceptOptionId,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      enter();
      await expect(readFile(join(workspace, "approved.txt"))).rejects.toThrow();
      enter(String(index + 1));
      await wait("执行完毕");
      expect(await readFile(join(workspace, "approved.txt"), "utf8")).toBe("x");
      expect(prompts).toHaveLength(4);
      enter("/exit");
      expect((await finished)[0]).toBe(0);
      expect(screen).toContain("\x1b[?2004l");
    } finally {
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
