import { EventEmitter, on } from "node:events";

import type { LocalPendingInput, LocalEvent, LocalStream } from "@repo/runtime-local/bridge";

import { help, parseCliArgs } from "./cli/args.ts";
import { sessionConnection } from "./cli/connection.ts";
import type { ImageDraft } from "./cli/file-processor.ts";
import { selectSession, openSessionSelector } from "./cli/session-picker.ts";
import { terminalInput } from "./cli/terminal-input.ts";
import { AgentSession } from "./core/agent-session.ts";
import { safeText } from "./core/messages.ts";
import { listSessions, type SessionDestination } from "./core/session-manager.ts";
import { SessionStream } from "./core/session-stream.ts";
import { SETTINGS_DEFAULTS } from "./core/settings-defaults.ts";
import { handleCommand, type Action } from "./modes/commands.ts";
import type { RunningTaskAction } from "./modes/interactive/components/running-task-selector.ts";
import type { InteractiveMode } from "./modes/interactive/interactive-mode.ts";
import { PrintMode } from "./modes/print-mode.ts";

type ClientAction =
  | Action
  | { type: "navigate"; destination: SessionDestination }
  | { type: "running-task"; action: RunningTaskAction; target: string };

export async function main(argv: string[]) {
  const options = await parseCliArgs(argv);
  if (!options) return;
  const { values, command, args, interactive, terminal, useTui, pickSession, id, origin, workspace } = options;
  const exit = new AbortController();
  const events = new EventEmitter();
  const queue = on(events, "event");
  const transport = sessionConnection(
    origin,
    exit.signal,
    ["exec", "resume", "list", "stop"].includes(command),
    (event) => events.emit("event", event),
  );
  const { connection, load, logout } = transport;
  const interrupt = () => {
    process.exitCode = 130;
    exit.abort();
  };
  const enqueue = (action: ClientAction) => events.emit("event", { ...action, owner: ui });
  const quit = () => {
    exit.abort();
    cancelSelection?.();
    events.emit("event", { type: "quit" });
  };
  let cancelSelection: (() => void) | undefined;
  const submit = (line: string, mode?: LocalPendingInput["mode"], draft?: ImageDraft): void => {
    enqueue({ type: "input", line, target: output.activeTurn, mode, draft });
  };
  let ui: InteractiveMode | undefined;
  let background = false;
  const printer = useTui ? undefined : new PrintMode(Boolean(values.json));
  function createSessionStream(view?: InteractiveMode): SessionStream {
    const next = new SessionStream(view ?? printer!);
    if (view) {
      view.onResponse = (command) => enqueue({ type: "respond", command });
      view.onIdle = () => next.present();
      view.onCycle = (action) => enqueue({ type: "cycle", action });
      view.onRunningTask = (action, target) => {
        view.loading(action === "background" ? "Moving task to the background…" : "Cancelling task…", false);
        enqueue({ type: "running-task", action, target });
      };
    }
    return next;
  }
  let output: SessionStream;
  let input: ReturnType<typeof terminalInput> | undefined;
  try {
    if (command === "logout") return await logout();
    process.once("SIGINT", interrupt);
    try {
      await transport.start(terminal || command === "login");
    } catch (error) {
      if (exit.signal.aborted) return;
      throw error;
    } finally {
      process.off("SIGINT", interrupt);
    }
    if (exit.signal.aborted) return;
    if (command === "login") {
      process.stderr.write("Signed in to " + origin + "\n");
      return;
    }
    const Interactive = useTui ? (await import("./modes/interactive/interactive-mode.ts")).InteractiveMode : undefined;
    const terminalSettings = { ...SETTINGS_DEFAULTS, tuiMode: options.tuiMode };
    if (Interactive) ui = new Interactive(submit, quit, undefined, terminalSettings);
    output = createSessionStream(ui);
    if (!useTui && interactive) input = terminalInput(terminal, quit);
    if (terminal && workspace && !ui) process.stderr.write("Workspace " + safeText(workspace) + "\n");
    ui?.start(workspace, command === "chat");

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
      ui.loading("Resuming session…");
    }
    if (command === "stop") {
      await (await connection()).call("stop", { id, expectedTurnId: values.turn });
      return;
    }
    let session = new AgentSession(connection, sessionId, output);
    if (workspace) {
      let providerId = values.provider;
      if (!providerId && ui) {
        ui.loading("Loading models…");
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
        | (ClientAction & { owner?: InteractiveMode })
        | { type: "quit" };
      if ("source" in event && event.source !== transport.source) continue;
      if ("owner" in event && event.owner !== ui) continue;
      if (event.type === "running-task") {
        if (!ui || exit.signal.aborted) continue;
        try {
          if (!session.id || output.status !== "running" || output.turnId !== event.target)
            throw new Error("The task changed. Choose an action again.");
          if (event.action === "background") {
            await transport.background(session.id, event.target);
            background = true;
          } else await session.stop(event.target);
          if (event.action !== "cancel") break;
        } catch (error) {
          output.reportError(error instanceof Error ? error.message : "Action failed. Check the current task.");
        }
        ui.dismiss();
        output.present();
        continue;
      }
      if (event.type === "navigate") {
        if (!ui || !Interactive || exit.signal.aborted) continue;
        const { destination } = event;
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
            ({ stream } = await transport.replace(nextId, (message) => output.notice(message)));
          }
        } catch (error) {
          ui.dismiss();
          output.reportError("Could not switch sessions" + (error instanceof Error ? " · " + error.message : ""));
          output.present();
          continue;
        }
        const models = ui.models;
        ui.leaveSession();
        ui = new Interactive(submit, quit, undefined, terminalSettings);
        ui.models = models;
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
        if (!interactive) throw new Error("Stopped waiting. Use comer resume to check the result.");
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
            openSessionSelector(line, connection, ui, session, (destination) =>
              enqueue({ type: "navigate", destination }),
            );
          } else await handleCommand(event, session, ui, load, enqueue);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Local request failed.";
          if (event.type === "input" && ui) ui.restore(event.draft?.raw ?? event.line, message);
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
          output.notice("Input required. Use comer resume to continue this session.");
          process.exitCode = 2;
          break;
        }
      }
      if (!("sessionId" in event) || event.sessionId !== session.id) continue;
      if (event.type === "session-removed") throw new Error("This session was deleted.");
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
    if (background) process.stderr.write("Task running in the background. It will pause for questions or approval.\n");
    exit.abort();
    input?.close();
    await queue.return?.();
    await transport.close();
  }
}
