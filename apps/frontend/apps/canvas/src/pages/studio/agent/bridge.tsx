import { createAgent, registerTools, type AgentAction } from "@ui-sdk/react/agent";
import { useLayoutEffect, useSyncExternalStore } from "react";

import { isStudioAction } from "./actions";

export type CanvasPermissionMode = "confirm" | "allow" | "read-only";
type PermissionRequest = { action: AgentAction; resolve: (allowed: boolean) => void };
type BridgeState = { mode: CanvasPermissionMode; request: PermissionRequest | null; shareSelection: boolean };

export function createCanvasBridge() {
  let state: BridgeState = { mode: "confirm", request: null, shareSelection: false };
  let active = false;
  let selectionRequest = 0;
  const listeners = new Set<() => void>();
  function publish(next: BridgeState) {
    state = next;
    for (const listener of listeners) listener();
  }
  function setMode(mode: CanvasPermissionMode) {
    state.request?.resolve(false);
    publish({ ...state, mode, request: null });
  }
  function permitted(action: AgentAction) {
    return active && state.mode !== "read-only" && isStudioAction(action);
  }
  function allow(action: AgentAction, { signal }: { signal: AbortSignal }): boolean | Promise<boolean> {
    if (signal.aborted || !permitted(action)) return false;
    if (state.request) return false;
    if (
      state.mode === "allow" &&
      !action.confirm &&
      action.component === "canvas-board" &&
      action.action === "selectNodes"
    )
      return true;
    return new Promise<boolean>((resolve) => {
      const finish = (allowed: boolean) => {
        signal.removeEventListener("abort", abort);
        if (state.request?.resolve === finish) publish({ ...state, request: null });
        resolve(allowed);
      };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      publish({ ...state, request: { action, resolve: finish } });
    });
  }

  // Construct before children mount so the SDK observes their first render.
  const agent = createAgent({ allow });
  return {
    setMode,
    snapshot: () => state,
    setShareSelection(enabled: boolean) {
      selectionRequest++;
      publish({ ...state, shareSelection: enabled });
    },
    prepareContext() {
      if (!active || !state.shareSelection) return undefined;
      const board = agent
        .snapshot()
        .find((item) => item.component === "canvas-board" && !item.offPage && !item.disabled);
      if (!Array.isArray(board?.selected) || !board.selected.length) return undefined;
      const prepared = selectionRequest;
      return {
        text: "画布选中节点 ID（页面数据）\n" + JSON.stringify(board.selected),
        acknowledge() {
          if (active && selectionRequest === prepared) publish({ ...state, shareSelection: false });
        },
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mount() {
      active = true;
      // WebMCP checks the same scope after the bridge obtains consent.
      const unregister = webMCPAvailable() ? registerTools(agent, { allow: permitted }) : undefined;
      return () => {
        active = false;
        selectionRequest++;
        unregister?.();
        state.request?.resolve(false);
        publish({ mode: "confirm", request: null, shareSelection: false });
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

export function useBridgeState(bridge: CanvasBridge) {
  return useSyncExternalStore(bridge.subscribe, bridge.snapshot, bridge.snapshot);
}

export function useWebMCPRegistration(bridge: CanvasBridge) {
  useLayoutEffect(() => bridge.mount(), [bridge]);
}

export function webMCPAvailable(): boolean {
  const context = (globalThis.document as (Document & { modelContext?: { registerTool?: unknown } }) | undefined)
    ?.modelContext;
  return typeof context?.registerTool === "function";
}
