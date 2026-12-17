import type { LocalSessionPage, LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";

import type { AgentSession } from "../core/agent-session.ts";
import { listSessions, sessionTree, type SessionDestination } from "../core/session-manager.ts";
import type { InteractiveMode } from "../modes/interactive/interactive-mode.ts";

export async function selectSession(
  connection: LocalClient,
  signal: AbortSignal,
  ui: InteractiveMode,
  sessionId: string | undefined,
  query: string,
  choose: (id: string) => void,
  cancel?: () => void,
) {
  if (signal.aborted) return;
  const items: LocalSessionPage["items"] = [];
  for await (const item of listSessions(connection, signal)) items.push(item);
  if (signal.aborted) return;
  if (!items.length) throw new Error("没有可恢复的本地会话");
  ui.selectSession({
    items,
    query,
    current: sessionId,
    get: (id) => connection.call<LocalSessionSnapshot>("get", { id }),
    remove: (id) => connection.call<void>("remove", id),
    choose,
    cancel,
  });
}

export function openSessionSelector(
  line: string,
  connection: () => Promise<LocalClient>,
  ui: InteractiveMode,
  session: AgentSession,
  enqueue: (destination: SessionDestination) => void,
) {
  const navigate = (destination: SessionDestination) => {
    ui.loading("正在切换会话…");
    enqueue(destination);
  };
  if (line === "/new") return navigate({ type: "new" });
  ui.selectors.load(
    "正在加载会话…",
    async (signal) => {
      if (line.startsWith("/resume")) {
        await selectSession(await connection(), signal, ui, session.output.snapshot?.id, line.slice(7).trim(), (id) =>
          navigate({ type: "resume", id }),
        );
        return;
      }
      const snapshot = await session.getSnapshot();
      if (signal.aborted) return;
      if (snapshot.status === "running" || snapshot.status === "waiting") throw new Error("请先结束当前轮次");
      if (line === "/clone") {
        const leaf = snapshot.messages.at(-1);
        if (leaf?.role !== "assistant") throw new Error("没有可复制的回答");
        return navigate({ type: "fork", target: leaf.id });
      }
      ui.dismiss();
      const tree = sessionTree(snapshot);
      if (line === "/fork") ui.showUserMessageSelector(tree, navigate);
      else ui.showTreeSelector(tree, navigate);
    },
    (error) => ui.restore(line, error instanceof Error ? error.message : "无法加载会话"),
  );
}
