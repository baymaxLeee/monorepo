import { EventEmitter, on } from "node:events";

import { scheduleRefresh, TransientAuthError, withAccessRecovery } from "@repo/runtime-local/auth";
import type { LocalPendingInput, LocalEvent, LocalStream } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { resolveRuntimeHome } from "@repo/runtime-local/home";

import { help, parseCliArgs } from "./cli/args.ts";
import { platformLogin } from "./cli/auth-login.ts";
import { selectSession, openSessionSelector } from "./cli/session-picker.ts";
import { terminalInput } from "./cli/terminal-input.ts";
import { AgentSession } from "./core/agent-session.ts";
import { safeText } from "./core/messages.ts";
import { providers } from "./core/model-registry.ts";
import { listSessions, type SessionDestination } from "./core/session-manager.ts";
import { SessionStream } from "./core/session-stream.ts";
import { SETTINGS_DEFAULTS } from "./core/settings-defaults.ts";
import { handleCommand, type Action } from "./modes/commands.ts";
import type { InteractiveMode } from "./modes/interactive/interactive-mode.ts";
import { PrintMode } from "./modes/print-mode.ts";

export async function main(argv: string[]) {
  const options = await parseCliArgs(argv);
  if (!options) return;
  const { values, command, args, interactive, terminal, useTui, pickSession, id, origin, workspace } = options;
  const events = new EventEmitter();
  const queue = on(events, "event");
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
  let renewal: Promise<unknown> | undefined;
  let cancelRefresh: (() => void) | undefined;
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
  const input = !useTui && interactive ? terminalInput(terminal, quit) : undefined;
  try {
    if (terminal && workspace && !ui) process.stderr.write("本地项目 " + safeText(workspace) + "\n");
    const { authenticate, logout } = platformLogin(origin, exit.signal);
    if (command === "logout") return await logout();
    const interrupt = () => {
      process.exitCode = 130;
      quit();
    };
    process.once("SIGINT", interrupt);
    let initial;
    try {
      initial = await authenticate(terminal || command === "login");
    } catch (error) {
      if (exit.signal.aborted) return;
      throw error;
    } finally {
      process.off("SIGINT", interrupt);
    }
    if (exit.signal.aborted) return;
    if (command === "login") {
      process.stderr.write("已登录 " + origin + "\n");
      return;
    }
    ui?.start(workspace, command === "chat");

    if (exit.signal.aborted) return;
    let source: symbol | undefined;
    let login = initial;
    async function refresh(rejectedToken?: string) {
      cancelRefresh?.();
      const next = await authenticate(false, rejectedToken);
      if (client && next.accessToken !== login.accessToken) await client.authorize(next);
      login = next;
      if (!exit.signal.aborted) renew();
      return login;
    }
    async function recover({ accessToken: rejectedToken }: typeof login) {
      await renewal;
      if (login.accessToken !== rejectedToken) return login;
      return refresh(rejectedToken);
    }
    // Discard late frames from the old socket when switching conversations.
    async function connect() {
      const source = Symbol();
      return withAccessRecovery(
        login,
        async (auth) => ({
          source,
          auth,
          opened: await LocalClient.open(__dirname, resolveRuntimeHome(), auth, (event) =>
            events.emit("event", { ...event, source }),
          ),
        }),
        recover,
      );
    }
    // Commands are serialized. A blank composer needs neither a socket nor a worker.
    async function connection() {
      if (client) return client;
      const { auth, opened, source: nextSource } = await connect();
      try {
        await renewal;
        exit.signal.throwIfAborted();
        if (auth !== login) await opened.authorize(login);
        source = nextSource;
        client = opened;
        return opened;
      } catch (error) {
        await opened.close().catch(() => {});
        throw error;
      }
    }
    const load = () =>
      withAccessRecovery(login, (current) => providers(origin, current.accessToken, exit.signal), recover);
    function renew() {
      cancelRefresh = scheduleRefresh(Date.parse(login.expiresAt), () => {
        renewal = refresh().catch((error: unknown) => {
          if (exit.signal.aborted) return;
          if (error instanceof TransientAuthError && Date.parse(login.expiresAt) > Date.now()) {
            renew();
            return;
          }
          events.emit("event", {
            type: "runtime-error",
            message: error instanceof Error ? error.message : "登录续期失败，请重新登录并恢复会话",
          });
        });
      });
    }
    renew();
    if (exit.signal.aborted) return;
    let sessionId = id;
    if (command === "list") {
      for await (const item of listSessions(await connection(), exit.signal)) printer!.summary(item);
      return;
    }
    if (pickSession && ui) {
      const choice = Promise.withResolvers<string | undefined>();
      cancelSelection = () => choice.resolve(undefined);
      await selectSession(await connection(), exit.signal, ui, sessionId, "", choice.resolve, cancelSelection);
      sessionId = await choice.promise;
      cancelSelection = undefined;
      if (!sessionId) return;
      ui.loading("正在恢复会话…");
    }
    if (command === "stop") {
      await (await connection()).call("stop", { id, expectedTurnId: values.turn });
      return;
    }
    let session = new AgentSession(connection, sessionId, output);
    if (workspace) {
      let providerId = values.provider;
      if (!providerId && ui) {
        ui.loading("正在加载模型…");
        const available = await load();
        if (exit.signal.aborted) return;
        ui.models = available;
        providerId = (available.find((model) => model.is_default) ?? available[0]!).id;
      }
      session.prepare({ workspace, providerId: providerId!, reasoningEffort: "medium" });
    } else if (!sessionId) throw new Error(help);
    if (sessionId) printer?.session(sessionId);
    if (interactive) {
      if (sessionId) await session.attach();
      if (!ui)
        void (async () => {
          for await (const line of input!.lines) submit(line);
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
        let stream: LocalStream | undefined;
        let nextId: string | undefined;
        const previousView = output.snapshot!;
        try {
          if (destination.type !== "new") {
            nextId = await session.navigate(destination);
            if (nextId === session.id) {
              ui.dismiss();
              if ("draft" in destination && destination.draft) ui.setDraft(destination.draft);
              output.present();
              continue;
            }
          }
          if (nextId || session.id) {
            const candidate = await connect();
            next = candidate.opened;
            if (nextId) stream = await next.call<LocalStream>("openStream", nextId);
            await renewal;
            if (candidate.auth !== login) await next.authorize(login);
            if (!next.connected || exit.signal.aborted) throw new Error("本地连接已关闭");
            const previous = client;
            client = next;
            source = candidate.source;
            await previous?.close().catch(() => output.notice("旧会话连接已断开"));
          }
        } catch (error) {
          await next?.close().catch(() => {});
          ui.dismiss();
          output.reportError("切换会话失败" + (error instanceof Error ? " · " + error.message : ""));
          output.present();
          continue;
        }
        ui.leaveSession();
        ui = new Interactive(submit, quit, undefined, terminalSettings);
        ui.start(stream?.sessionSnapshot.workspace ?? previousView.workspace);
        output = createSessionStream(ui);
        session = new AgentSession(connection, nextId, output);
        if (stream) output.attach(stream);
        else session.prepare(previousView);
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
      if (event.type === "session-updated" && event.sessionSnapshot.id === session.id) {
        output.state(event.sessionSnapshot);
        if (!interactive && event.sessionSnapshot.status === "waiting") {
          output.notice("需要交互，请使用 resume 继续此会话");
          process.exitCode = 2;
          break;
        }
      }
      if (!("sessionId" in event) || event.sessionId !== session.id) continue;
      if (event.type === "session-removed") throw new Error("当前会话已删除");
      if (event.type === "session-changed" && interactive) await session.attach();
      const end = event.type === "stream" && output.receive(event);
      if (end && !interactive) {
        if (end.status !== "idle") process.exitCode = 1;
        break;
      }
      output.present();
    }
  } catch (error) {
    if (!exit.signal.aborted || error !== exit.signal.reason) throw error;
  } finally {
    ui?.close();
    await renewal;
    cancelRefresh?.();
    input?.close();
    await queue.return?.();
    await client?.close();
  }
}
