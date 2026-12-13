import { EventEmitter, on } from "node:events";
import { realpath } from "node:fs/promises";
import { clearLine, createInterface, cursorTo } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";

import { sessionSchema } from "@repo/local-agent-runtime/auth";
import type { LocalEvent, LocalStream, LocalSessionPage, LocalSessionSnapshot } from "@repo/local-agent-runtime/bridge";
import { LocalClient } from "@repo/local-agent-runtime/client";
import { resolveRuntimeHome } from "@repo/local-agent-runtime/home";
import { platformUrl } from "@repo/local-agent-runtime/platform-url";
import { z } from "zod";

import { Output, safeText } from "./output";
import { Session, type Action } from "./session";
import { providers, selectModel } from "./settings";
import type { Terminal } from "./terminal";

const help = [
  "baymax [chat] [--workspace DIR] [--provider ID] [--fullscreen]",
  "baymax list",
  "baymax resume [SESSION] [--fullscreen]",
  'baymax exec [--session SESSION | --provider ID [--workspace DIR]] "消息"',
  "baymax stop SESSION --turn TURN",
  "",
  "终端会提示输入账号和密码。可指定 --account ACCOUNT 和 --origin URL（默认 http://localhost:3000）。",
  "脚本使用 --account 和 --password-stdin 从标准输入读取一行密码。--json 输出 JSON Lines。",
  "新会话默认授权读写启动目录，--workspace DIR 可改选项目。继续会话沿用原项目。",
  "模型请求会发送到平台。新会话使用审批模式。",
  "输入 / 查看命令，Tab 补全，Enter 选择。支持 /model、/effort、/permissions、/respond、/steer、/stop、/context、/copy、/hotkeys、/resume、/fullscreen 和 /exit。",
  "交互模式默认全屏。点击执行过程切换当前轮次，Ctrl+O 切换全部。/fullscreen 切换终端原生滚动。",
  "按 Ctrl+V 粘贴图片，或拖入文件、输入 @./路径。Ctrl+J 换行，Enter 发送，运行中可追加指令。",
  "非终端可用 /choose 交互ID 选项ID、/answer 交互ID 文本。",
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
      fullscreen: { type: "boolean" },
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
  const pickSession = command === "resume" && useTui && args.length === 0;
  const id = command === "resume" || command === "stop" ? args[0] : values.session;
  if (
    (values.fullscreen && !useTui) ||
    (!values.account && !promptAccount) ||
    !["chat", "list", "resume", "exec", "stop"].includes(command) ||
    (command === "exec"
      ? !args.join(" ").trim()
      : !pickSession && args.length !== (command === "resume" || command === "stop" ? 1 : 0)) ||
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
  const writer = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    terminal,
    historySize: 0,
    crlfDelay: Infinity,
    output: Object.assign(writer, { columns: process.stderr.columns }),
  });
  // Mute immediately on the account newline, even if a paste includes the password.
  if (promptAccount)
    lines.once("line", () => {
      muted = true;
    });
  const input = lines[Symbol.asyncIterator]();
  const events = new EventEmitter();
  const queue = on(events, "event");
  // Discard late frames from the old socket, including errors after a successful switch.
  function connect(login: Parameters<typeof LocalClient.open>[2]) {
    const source = Symbol();
    return {
      source,
      opening: LocalClient.open(__dirname, resolveRuntimeHome(), login, (event) =>
        events.emit("event", { ...event, source }),
      ),
    };
  }
  const enqueue = (action: Action | { type: "resume"; id: string }) => events.emit("event", { ...action, owner: ui });
  const exit = new AbortController();
  const quit = () => {
    exit.abort();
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
  const TerminalView = useTui ? (await import("./terminal")).Terminal : undefined;
  let ui: Terminal | undefined = TerminalView
    ? new TerminalView(submit, quit, undefined, values.fullscreen)
    : undefined;
  function createOutput(view?: Terminal): Output {
    const next = new Output(
      Boolean(values.json),
      view ? { terminal: view, respond: (command) => enqueue({ type: "respond", command }) } : undefined,
    );
    if (view) {
      view.onIdle = () => next.present();
      view.onCycle = (action) => enqueue({ type: "cycle", action });
    }
    return next;
  }
  let output = createOutput(ui);
  try {
    const cancelled = Promise.withResolvers<never>();
    const cancelLogin = () => cancelled.reject(new Error("已退出登录"));
    lines.once("SIGINT", cancelLogin);
    if (terminal && workspace && !ui) process.stderr.write("本地项目 " + safeText(workspace) + "\n");
    let account = values.account;
    if (promptAccount) {
      lines.setPrompt(ui?.accountPrompt ?? "平台账号 ");
      lines.prompt();
      const answer = await Promise.race([input.next(), cancelled.promise]);
      if (answer.done || !answer.value.trim()) throw new Error("请提供账号");
      account = answer.value.trim();
      if (ui && process.stderr.isTTY) ui.clearAccount(lines.getPrompt() + answer.value);
    }
    if (terminal) process.stderr.write(ui?.passwordPrompt ?? "密码 ");
    const password = await Promise.race([input.next(), cancelled.promise]);
    lines.off("SIGINT", cancelLogin);
    muted = false;
    if (ui && process.stderr.isTTY) {
      cursorTo(process.stderr, 0);
      clearLine(process.stderr, 0);
    } else if (terminal) process.stderr.write("\n");
    if (password.done || !password.value) throw new Error("请提供密码");
    if (ui) {
      lines.close();
      ui.start(workspace);
    }
    const cookies = new Map<string, string>();
    async function authenticate(body?: string) {
      const response = await fetch(origin + "/api/iam-server/" + (body ? "login" : "refresh"), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([exit.signal, AbortSignal.timeout(15_000)]),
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
    if (exit.signal.aborted) return;
    const first = connect(initial.login);
    let source = first.source;
    client = await first.opening;
    let renewal: Promise<void> | undefined;
    let connection = client;
    let login = initial.login;
    const load = () => providers(origin, login.accessToken, exit.signal);
    function renew(remaining: number) {
      if (remaining > 2 ** 31 - 1) {
        timer = setTimeout(() => renew(remaining - (2 ** 31 - 1)), 2 ** 31 - 1);
        timer.unref();
        return;
      }
      timer = setTimeout(
        () => {
          renewal = authenticate()
            .then(async (next) => {
              if (!connection.connected) return;
              await connection.authorize(next.login);
              login = next.login;
              if (connection.connected) renew(next.remaining);
            })
            .catch(() => {
              events.emit("event", { type: "runtime-error", message: "登录已过期，请重新登录并恢复会话" });
            });
        },
        Math.max(remaining - 30_000, remaining / 2),
      );
      timer.unref();
    }
    renew(initial.remaining);
    if (exit.signal.aborted) return;
    let sessionId = id;
    async function* summaries() {
      let cursor: LocalSessionPage["nextCursor"] = null;
      do {
        const page: LocalSessionPage = await connection.call("list", cursor ? { cursor } : {});
        yield* page.items;
        cursor = page.nextCursor;
      } while (cursor && !exit.signal.aborted);
    }
    if (command === "list") {
      for await (const item of summaries()) output.summary(item);
      return;
    }
    async function sessions(query: string, choose: (id: string) => void, cancel?: () => void) {
      const items: LocalSessionPage["items"] = [];
      for await (const item of summaries()) items.push(item);
      if (!ui || exit.signal.aborted) return;
      if (!items.length) throw new Error("没有可恢复的本地会话");
      ui.selectSession({
        items,
        query,
        current: sessionId,
        get: (id) => connection.call<LocalSessionSnapshot>("get", { id }),
        choose,
        cancel,
      });
    }
    if (pickSession && ui) {
      const choice = Promise.withResolvers<string | undefined>();
      cancelSelection = () => choice.resolve(undefined);
      await sessions("", choice.resolve, cancelSelection);
      sessionId = await choice.promise;
      cancelSelection = undefined;
      if (!sessionId) return;
      ui.loading("正在恢复会话…");
    }
    if (command === "stop") {
      await client.call("stop", { id, expectedTurnId: values.turn });
      return;
    }
    if (workspace) {
      let providerId = values.provider;
      if (!providerId && ui) {
        ui.loading("正在加载模型…");
        const available = await load();
        if (exit.signal.aborted) return;
        const selection = Promise.withResolvers<string | undefined>();
        cancelSelection = () => selection.resolve(undefined);
        selectModel(ui, available, undefined, selection.resolve, cancelSelection);
        providerId = await selection.promise;
        cancelSelection = undefined;
        if (!providerId) return;
      }
      ui?.loading("正在打开项目…");
      await client.call("grantWorkspace", workspace);
      if (exit.signal.aborted) return;
      const created = await client.call<LocalSessionSnapshot>("create", {
        workspace,
        providerId,
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
        pluginActivations: [],
      });
      sessionId = created.id;
    }
    if (!sessionId) throw new Error(help);
    output.session(sessionId);
    let session = new Session(connection, sessionId, output, ui, load, enqueue);
    if (interactive) {
      await session.attach();
      if (!ui)
        void (async () => {
          for await (const line of input) submit(line);
          // EOF follows the queued commands. Only cancellation interrupts a live request.
          events.emit("event", { type: "quit" });
        })().catch(quit);
    } else {
      const text = args.join(" ");
      await session.send([{ type: "text", text }], null);
    }
    for await (const [item] of queue) {
      const event = item as
        | (LocalEvent & { source?: symbol })
        | ((Action | { type: "resume"; id: string }) & { owner?: Terminal })
        | { type: "quit" };
      if ("source" in event && event.source !== source) continue;
      if ("owner" in event && event.owner !== ui) continue;
      if (event.type === "resume") {
        if (!ui || !TerminalView) continue;
        if (event.id === sessionId) {
          ui.dismiss();
          output.present();
          continue;
        }
        let next: LocalClient | undefined;
        let stream: LocalStream;
        try {
          const auth = login;
          const candidate = connect(auth);
          next = await candidate.opening;
          stream = await next.call<LocalStream>("openStream", event.id);
          await renewal;
          if (auth !== login) await next.authorize(login);
          if (!next.connected || exit.signal.aborted) throw new Error("本地连接已关闭");
          const previous = connection;
          connection = client = next;
          source = candidate.source;
          await previous.close().catch(() => output.notice("旧会话连接已断开"));
        } catch (error) {
          await next?.close().catch(() => {});
          ui.dismiss();
          output.reportError("切换会话失败" + (error instanceof Error ? " · " + error.message : ""));
          output.present();
          continue;
        }
        const fullscreen = ui.fullscreen;
        ui.leaveSession();
        ui = new TerminalView(submit, quit, undefined, fullscreen);
        ui.start(stream.sessionSnapshot.workspace);
        output = createOutput(ui);
        sessionId = event.id;
        session = new Session(connection, sessionId, output, ui, load, enqueue);
        output.attach(stream);
        output.present();
        continue;
      }
      if (event.type === "quit") {
        if (!interactive) throw new Error("已停止等待，请使用 resume 核对执行结果");
        break;
      }
      if (event.type === "runtime-error") throw new Error(event.message);
      if (
        event.type === "cycle" ||
        event.type === "input" ||
        event.type === "respond" ||
        event.type === "model" ||
        event.type === "policy"
      ) {
        if (event.type === "input" && event.line.trim() === "/exit") break;
        try {
          if (ui && event.type === "input" && /^\/resume(?:\s|$)/.test(event.line.trim())) {
            const view = ui;
            view.loading("正在加载会话…");
            try {
              await sessions(event.line.trim().slice(7).trim(), (id) => {
                view.loading("正在切换会话…");
                enqueue({ type: "resume", id });
              });
            } catch (error) {
              view.dismiss();
              throw error;
            }
          } else await session.handle(event);
        } catch (error) {
          const message = error instanceof Error ? error.message : "本地请求失败";
          if (event.type === "input" && ui) ui.restore(event.line, message);
          else output.reportError(message);
          if (event.type === "cycle" || event.type === "respond" || event.type === "model" || event.type === "policy")
            await session.refresh();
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
  } catch (error) {
    if (!exit.signal.aborted || error !== exit.signal.reason) throw error;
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
