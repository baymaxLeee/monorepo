import { EventEmitter, on } from "node:events";

import type { LocalPendingInput, LocalEvent, LocalStream, LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { resolveRuntimeHome } from "@repo/runtime-local/home";

import { help, parseCliArgs } from "./cli/args.ts";
import { platformLogin } from "./cli/auth-login.ts";
import { createProcessLoginTerminal } from "./cli/auth-terminal.ts";
import { selectSession, openSessionSelector } from "./cli/session-picker.ts";
import { AgentSession } from "./core/agent-session.ts";
import { safeText } from "./core/messages.ts";
import { providers } from "./core/model-registry.ts";
import { listSessions, type SessionDestination } from "./core/session-manager.ts";
import { SessionStream } from "./core/session-stream.ts";
import { SETTINGS_DEFAULTS } from "./core/settings-defaults.ts";
import { handleCommand, type Action } from "./modes/commands.ts";
import type { InteractiveMode } from "./modes/interactive/interactive-mode.ts";
import { selectModel } from "./modes/interactive/settings.ts";
import { PrintMode } from "./modes/print-mode.ts";

export async function main(argv: string[]) {
  const options = await parseCliArgs(argv);
  if (!options) return;
  const { values, command, args, interactive, terminal, useTui, pickSession, id, origin, workspace } = options;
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
  const enqueue = (action: Action | { type: "navigate"; destination: SessionDestination }) =>
    events.emit("event", { ...action, owner: ui });
  const exit = new AbortController();
  const quit = () => {
    exit.abort();
    cancelSelection?.();
    events.emit("event", { type: "quit" });
  };
  let cancelSelection: (() => void) | undefined;
  let client: LocalClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  const submit = (line: string, mode?: LocalPendingInput["mode"]): void => {
    enqueue({ type: "input", line, target: output.activeTurn, mode });
  };
  const Interactive = useTui ? (await import("./modes/interactive/interactive-mode.ts")).InteractiveMode : undefined;
  const terminalSettings = { ...SETTINGS_DEFAULTS, tuiMode: options.tuiMode };
  let ui: InteractiveMode | undefined = Interactive
    ? new Interactive(submit, quit, undefined, terminalSettings)
    : undefined;
  const printer = !ui ? new PrintMode(Boolean(values.json)) : undefined;
  function createSessionStream(view?: InteractiveMode): SessionStream {
    const next = new SessionStream(view ?? printer!);
    if (view) {
      view.onResponse = (command) => enqueue({ type: "respond", command });
      view.onIdle = () => next.present();
      view.onCycle = (action) => enqueue({ type: "cycle", action });
    }
    return next;
  }
  let output = createSessionStream(ui);
  const loginTerminal = createProcessLoginTerminal(options, quit);
  try {
    if (terminal && workspace && !ui) process.stderr.write("本地项目 " + safeText(workspace) + "\n");
    const authenticate = platformLogin(origin, exit.signal);
    const loginBody = await loginTerminal.credentials();
    ui?.start(workspace);
    const initial = await authenticate(loginBody);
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
    if (command === "list") {
      for await (const item of listSessions(connection, exit.signal)) printer!.summary(item);
      return;
    }
    if (pickSession && ui) {
      const choice = Promise.withResolvers<string | undefined>();
      cancelSelection = () => choice.resolve(undefined);
      await selectSession(connection, exit.signal, ui, sessionId, "", choice.resolve, cancelSelection);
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
    printer?.session(sessionId);
    let session = new AgentSession(connection, sessionId, output);
    if (interactive) {
      await session.attach();
      if (!ui)
        void (async () => {
          for await (const line of loginTerminal.input) submit(line);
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
        | ((Action | { type: "navigate"; destination: SessionDestination }) & { owner?: InteractiveMode })
        | { type: "quit" };
      if ("source" in event && event.source !== source) continue;
      if ("owner" in event && event.owner !== ui) continue;
      if (event.type === "navigate") {
        if (!ui || !Interactive || exit.signal.aborted) continue;
        const { destination } = event;
        let next: LocalClient | undefined;
        let stream: LocalStream;
        let nextId: string;
        try {
          nextId = await session.navigate(destination);
          if (nextId === sessionId) {
            ui.dismiss();
            if ("draft" in destination && destination.draft) ui.setDraft(destination.draft);
            output.present();
            continue;
          }
          const auth = login;
          const candidate = connect(auth);
          next = await candidate.opening;
          stream = await next.call<LocalStream>("openStream", nextId);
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
        ui.leaveSession();
        ui = new Interactive(submit, quit, undefined, terminalSettings);
        ui.start(stream.sessionSnapshot.workspace);
        output = createSessionStream(ui);
        sessionId = nextId;
        session = new AgentSession(connection, sessionId, output);
        output.attach(stream);
        if ("draft" in destination && destination.draft) ui.setDraft(destination.draft);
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
        if (event.type === "input" && event.line.trim() === "/quit") break;
        try {
          const line = event.type === "input" ? event.line.trim() : "";
          if (ui && (/^\/resume(?:\s|$)/.test(line) || ["/fork", "/tree", "/new", "/clone"].includes(line))) {
            await openSessionSelector(line, connection, exit.signal, ui, session, (destination) =>
              enqueue({ type: "navigate", destination }),
            );
          } else await handleCommand(event, session, ui, load, enqueue);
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
    loginTerminal.close();
    await queue.return?.();
    await client?.close();
  }
}
