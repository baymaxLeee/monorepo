import { EventEmitter, on } from "node:events";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";

import { sessionSchema } from "@repo/local-agent-runtime/auth";
import type { LocalEvent, LocalSessionPage, LocalSessionSnapshot } from "@repo/local-agent-runtime/bridge";
import { LocalClient } from "@repo/local-agent-runtime/client";
import { resolveRuntimeHome } from "@repo/local-agent-runtime/home";
import { platformUrl } from "@repo/local-agent-runtime/platform-url";
import { z } from "zod";

import { Output, safeText } from "./output";
import { Session, type Action } from "./session";
import { providers, selectModel } from "./settings";
import type { Terminal } from "./terminal";

const help = [
  "baymax [chat] [--workspace DIR] [--provider ID]",
  "baymax list",
  "baymax resume SESSION",
  'baymax exec [--session SESSION | --provider ID [--workspace DIR]] "消息"',
  "baymax stop SESSION --turn TURN",
  "",
  "终端会提示输入账号和密码。可指定 --account ACCOUNT 和 --origin URL（默认 http://localhost:3000）。",
  "脚本使用 --account 和 --password-stdin 从标准输入读取一行密码。--json 输出 JSON Lines。",
  "新会话默认授权读写启动目录，--workspace DIR 可改选项目。继续会话沿用原项目。",
  "模型请求会发送到平台。新会话使用审批模式。",
  "交互终端输入 / 打开菜单。支持 /model、/effort、/permissions、/respond、/steer、/stop 和 /exit。",
  "可以拖入文件和文本，运行中按 Enter 追加指令。非终端可用 /choose 交互ID 选项ID、/answer 交互ID 文本。",
].join("\n");

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      account: { type: "string" },
      origin: { type: "string", default: "http://localhost:3000" },
      "password-stdin": { type: "boolean" },
      workspace: { type: "string" },
      provider: { type: "string" },
      session: { type: "string" },
      turn: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const [command = "chat", ...args] = positionals;
  const interactive = command === "resume" || command === "chat";
  const terminal = !!process.stdin.isTTY;
  const useTui = interactive && !values.json && terminal && !!process.stdout.isTTY;
  const promptAccount = terminal && !values["password-stdin"] && values.account === undefined;
  const creating = command === "chat" || (command === "exec" && values.session === undefined);
  const id = command === "resume" || command === "stop" ? args[0] : values.session;
  if (
    (!values.account && !promptAccount) ||
    !["chat", "list", "resume", "exec", "stop"].includes(command) ||
    (command === "exec"
      ? !args.join(" ").trim()
      : args.length !== (command === "resume" || command === "stop" ? 1 : 0)) ||
    (values.session !== undefined && command !== "exec") ||
    (id !== undefined && !z.uuid().safeParse(id).success) ||
    (command === "stop" ? !values.turn : values.turn !== undefined) ||
    (creating
      ? values.workspace === "" || (!values.provider && !useTui)
      : values.workspace !== undefined || values.provider !== undefined)
  )
    throw new Error(help);
  const origin = platformUrl(values.origin).origin;
  const workspace = creating ? await realpath(values.workspace ?? process.cwd()) : null;
  if (!values["password-stdin"] && !terminal) throw new Error("非交互登录请使用 --password-stdin");
  let muted = !promptAccount;
  const lines = createInterface({
    input: process.stdin,
    terminal,
    historySize: 0,
    crlfDelay: Infinity,
    output: new Writable({
      write(chunk, _encoding, done) {
        if (!muted) process.stderr.write(chunk);
        done();
      },
    }),
  });
  // Mute immediately on the account newline, even if a paste includes the password.
  if (promptAccount)
    lines.once("line", () => {
      muted = true;
    });
  const input = lines[Symbol.asyncIterator]();
  const events = new EventEmitter();
  const queue = on(events, "event");
  const emit = (event: LocalEvent) => events.emit("event", event);
  const enqueue = (action: Action) => events.emit("event", action);
  const quit = () => {
    cancelSelection?.();
    events.emit("event", { type: "quit" });
  };
  let cancelSelection: (() => void) | undefined;
  lines.on("SIGINT", quit);
  let client: LocalClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  const submit = (line: string): void => {
    enqueue({ type: "input", line, target: output.activeTurn });
  };
  const ui: Terminal | undefined = useTui ? new (await import("./terminal")).Terminal(submit, quit) : undefined;
  const output: Output = new Output(
    Boolean(values.json),
    ui ? { terminal: ui, respond: (command) => enqueue({ type: "respond", command }) } : undefined,
  );
  if (ui) ui.onIdle = () => output.present();
  try {
    const cancelled = Promise.withResolvers<never>();
    const cancelLogin = () => cancelled.reject(new Error("已退出登录"));
    lines.once("SIGINT", cancelLogin);
    if (terminal && workspace) process.stderr.write("本地项目 " + safeText(workspace) + "\n");
    let account = values.account;
    if (promptAccount) {
      process.stderr.write("平台账号 ");
      const answer = await Promise.race([input.next(), cancelled.promise]);
      if (answer.done || !answer.value.trim()) throw new Error("请提供账号");
      account = answer.value.trim();
    }
    if (terminal) process.stderr.write("密码 ");
    const password = await Promise.race([input.next(), cancelled.promise]);
    lines.off("SIGINT", cancelLogin);
    muted = false;
    if (terminal) process.stderr.write("\n");
    if (password.done || !password.value) throw new Error("请提供密码");
    if (ui) lines.close();
    const cookies = new Map<string, string>();
    async function authenticate(body?: string) {
      const response = await fetch(origin + "/api/iam-server/" + (body ? "login" : "refresh"), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: body ? { "Content-Type": "application/json" } : { Cookie: [...cookies.values()].join("; ") },
        body,
      });
      if (!response.ok) throw new Error("平台登录失败，请检查账号或重新登录");
      for (const item of response.headers.getSetCookie()) {
        const pair = item.split(";")[0]!;
        cookies.set(pair.split("=")[0]!, pair);
      }
      const { accessToken, expiresAt } = sessionSchema.parse(await response.json());
      const remaining = Date.parse(expiresAt) - Date.now();
      if (remaining <= 0) throw new Error("登录凭据已过期");
      return { login: { origin, accessToken, expiresAt }, remaining };
    }
    const initial = await authenticate(JSON.stringify({ account, password: password.value }));
    password.value = "";
    client = await LocalClient.open(__dirname, resolveRuntimeHome(), initial.login, emit);
    const connection = client;
    let token = initial.login.accessToken;
    const load = () => providers(origin, token);
    function renew(remaining: number) {
      if (remaining > 2 ** 31 - 1) {
        timer = setTimeout(() => renew(remaining - (2 ** 31 - 1)), 2 ** 31 - 1);
        timer.unref();
        return;
      }
      timer = setTimeout(
        () => {
          void authenticate()
            .then(async (next) => {
              if (!connection.connected) return;
              await connection.authorize(next.login);
              token = next.login.accessToken;
              if (connection.connected) renew(next.remaining);
            })
            .catch(() => emit({ type: "runtime-error", message: "登录已过期，请重新登录并恢复会话" }));
        },
        Math.max(remaining - 30_000, remaining / 2),
      );
      timer.unref();
    }
    renew(initial.remaining);
    if (command === "list") {
      let cursor: LocalSessionPage["nextCursor"] = null;
      do {
        const page: LocalSessionPage = await client.call("list", cursor ? { cursor } : {});
        for (const row of page.items) output.summary(row);
        cursor = page.nextCursor;
      } while (cursor);
      return;
    }
    if (command === "stop") {
      await client.call("stop", { id, expectedTurnId: values.turn });
      return;
    }
    let sessionId = id!;
    if (workspace) {
      let providerId = values.provider;
      if (!providerId && ui) {
        const available = await load();
        ui.start();
        const selection = Promise.withResolvers<string | undefined>();
        cancelSelection = () => selection.resolve(undefined);
        selectModel(ui, available, undefined, selection.resolve, cancelSelection);
        providerId = await selection.promise;
        cancelSelection = undefined;
        if (!providerId) return;
      }
      await client.call("grantWorkspace", workspace);
      const created = await client.call<LocalSessionSnapshot>("create", {
        workspace,
        providerId,
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
        pluginActivations: [],
      });
      sessionId = created.id;
    }
    ui?.start();
    output.session(sessionId);
    const session = new Session(connection, sessionId, output, ui, load, enqueue);
    if (interactive) {
      await session.attach();
      if (!ui)
        void (async () => {
          for await (const line of input) submit(line);
          quit();
        })().catch(quit);
    } else {
      const text = args.join(" ");
      await session.send(text, [{ type: "text", text }], null);
    }
    for await (const [item] of queue) {
      const event = item as LocalEvent | Action | { type: "quit" };
      if (event.type === "quit") {
        if (!interactive) throw new Error("已停止等待，请使用 resume 核对执行结果");
        break;
      }
      if (event.type === "runtime-error") throw new Error(event.message);
      if (
        event.type === "input" ||
        event.type === "respond" ||
        event.type === "send" ||
        event.type === "model" ||
        event.type === "policy"
      ) {
        if (event.type === "input" && event.line.trim() === "/exit") break;
        try {
          await session.handle(event);
        } catch (error) {
          output.notice(error instanceof Error ? error.message : "本地请求失败");
          if (event.type === "input") ui?.restore(event.line);
          if (event.type === "send") ui?.restore(event.text);
          if (event.type === "respond" || event.type === "model" || event.type === "policy") await session.attach();
        }
        output.present();
        continue;
      }
      if (event.type === "session-updated" && event.sessionSnapshot.id === sessionId) {
        output.state(event.sessionSnapshot);
        if (!interactive && event.sessionSnapshot.status === "waiting") {
          output.notice("需要交互，请使用 resume 继续此会话");
          process.exitCode = 2;
          break;
        }
      }
      if (!("sessionId" in event) || event.sessionId !== sessionId) continue;
      if (event.type === "session-removed") throw new Error("当前会话已删除");
      if (event.type === "session-changed" && interactive) await session.attach();
      if (event.type === "stream" && output.receive(event) && !interactive) {
        if (output.status !== "idle") throw new Error(output.error ?? "执行未成功结束，请查看会话");
        break;
      }
      output.present();
    }
  } finally {
    ui?.close();
    clearTimeout(timer);
    lines.close();
    await queue.return?.();
    await client?.close();
  }
}
void run().catch((error: unknown) => {
  process.stderr.write(safeText(error instanceof Error ? error.message : "本地命令失败") + "\n");
  process.exitCode = 1;
});
