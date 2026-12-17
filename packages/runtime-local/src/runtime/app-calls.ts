import { findAppCallback, callMcpAppTool } from "@repo/runtime-core";

import { resolveLocalPlugins } from "./local-plugins";
import type { LocalSessionOptions } from "./session-manager";
import type { LocalSessionStore } from "./session-store";

export class AppCalls {
  private readonly requests = new Map<string, { id: string; controller: AbortController }>();
  constructor(
    private readonly store: LocalSessionStore,
    private readonly options: Pick<LocalSessionOptions, "directory" | "resolvePlugins">,
  ) {}
  abortAll(sessionId?: string) {
    for (const call of this.requests.values())
      if (sessionId === undefined || sessionId === call.id) call.controller.abort();
  }
  cancel(id: string, requestId: string) {
    const active = this.requests.get(requestId);
    if (active?.id === id) active.controller.abort();
  }
  async call(id: string, requestId: string, toolCallId: string, name: string, args: Record<string, unknown>) {
    if (this.requests.has(requestId)) throw new Error("工具请求不可用");
    const sessionSnapshot = this.store.snapshot(id);
    const receipt = findAppCallback(
      sessionSnapshot.messages.filter((message) => message.role === "assistant").flatMap((message) => message.parts),
      toolCallId,
      name,
    );
    const selection = sessionSnapshot.pluginActivations.filter((p) => p.pluginId === receipt.pluginId);
    if (!selection.length) throw new Error("此会话未启用该插件");
    const controller = new AbortController();
    this.requests.set(requestId, { id, controller });
    try {
      const { snapshot } = await resolveLocalPlugins(
        this.options.directory,
        null,
        selection,
        (selected, signal) => this.options.resolvePlugins(selected, signal),
        controller.signal,
      );
      if (snapshot.plugins.some((p) => p.manifest.source === "system" || p.manifest.trust === "system"))
        throw new Error("系统插件需要云端执行");
      return await callMcpAppTool(snapshot, receipt, args, controller.signal);
    } catch {
      throw new Error("工具调用未完成，请重新执行原工具");
    } finally {
      this.requests.delete(requestId);
    }
  }
}
