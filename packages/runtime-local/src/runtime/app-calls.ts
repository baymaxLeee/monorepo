import { findAppCallback, callMcpAppTool } from "@repo/agent-plugins";

import type { LocalSessionOptions } from "./session-manager";
import type { LocalSessionStore } from "./session-store";

export class AppCalls {
  private readonly requests = new Map<string, { id: string; controller: AbortController }>();
  constructor(
    private readonly store: LocalSessionStore,
    private readonly options: Pick<LocalSessionOptions, "resolvePlugins">,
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
    const controller = new AbortController();
    this.requests.set(requestId, { id, controller });
    try {
      const snapshot = await this.options.resolvePlugins(controller.signal);
      if (snapshot.plugins.some((p) => p.manifest.id === receipt.pluginId && p.manifest.trust === "system"))
        throw new Error("系统插件需要云端执行");
      return await callMcpAppTool(snapshot, receipt, args, controller.signal);
    } catch {
      throw new Error("工具调用未完成，请重新执行原工具");
    } finally {
      this.requests.delete(requestId);
    }
  }
}
