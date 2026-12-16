import { createAgent, registerTools, type AgentAction } from "@ui-sdk/react/agent";
import { useLayoutEffect } from "react";

import { isStudioAction } from "./actions";

type BrowserRequest = { action: AgentAction; resolve: (allowed: boolean) => void };

export function createCanvasBridge() {
  let request: BrowserRequest | null = null;
  let active = false;
  const listeners = new Set<() => void>();
  function publish(next: BrowserRequest | null) {
    request = next;
    for (const listener of listeners) listener();
  }
  function permitted(action: AgentAction) {
    return active && isStudioAction(action);
  }
  // Browser agents have no session clearance. Only the browser registration adds this check.
  function confirmBrowserStep(action: AgentAction, { signal }: { signal: AbortSignal }): boolean | Promise<boolean> {
    if (signal.aborted || !permitted(action) || request) return false;
    return new Promise<boolean>((resolve) => {
      const finish = (allowed: boolean) => {
        signal.removeEventListener("abort", abort);
        if (request?.resolve === finish) publish(null);
        resolve(allowed && permitted(action));
      };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      publish({ action, resolve: finish });
    });
  }

  const agent = createAgent({ allow: permitted });
  return {
    browserRequest: () => request,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mount() {
      active = true;
      const unregister = webMCPAvailable() ? registerTools(agent, { allow: confirmBrowserStep }) : undefined;
      return () => {
        active = false;
        unregister?.();
        request?.resolve(false);
      };
    },
    async execute(toolName: string, input: unknown, { signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      if (!active) throw new Error("画布已经关闭");
      if (toolName === "snapshot") return agent.snapshot();
      if (toolName === "query") {
        const query = (input ?? {}) as Parameters<typeof agent.query>[0];
        const result = await agent.query(query);
        signal.throwIfAborted();
        return result;
      }
      if (toolName === "act") return agent.act(input as Parameters<typeof agent.act>[0], { signal });
      throw new Error(`不支持的页面工具 ${toolName}`);
    },
  };
}
export type CanvasBridge = ReturnType<typeof createCanvasBridge>;

export function useWebMCPRegistration(bridge: CanvasBridge) {
  useLayoutEffect(() => bridge.mount(), [bridge]);
}

function webMCPAvailable(): boolean {
  const context = (globalThis.document as (Document & { modelContext?: { registerTool?: unknown } }) | undefined)
    ?.modelContext;
  return typeof context?.registerTool === "function";
}
