// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { desktopExtension, type DesktopHost } from "../../src/index.js";
import { DESKTOP_VERSION } from "../../src/lib/desktop.js";

// Drive the official process client. Each fixture owns its control process.
export function fixture(version = DESKTOP_VERSION, access = { accessibility: "granted", screenRecording: "granted" }) {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let stops = 0;
  const waiting = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const reply = (name: string, args: Record<string, unknown>): unknown => {
    if (name === "desktop_status")
      return {
        structuredContent: {
          ok: true,
          data: {
            platform: "macos",
            state_root: "/private/secret",
            permissions: {
              accessibility: { state: access.accessibility },
              screen_recording: { state: access.screenRecording },
            },
          },
        },
        content: [],
      };
    if (name === "desktop_wait" && args.ms === 30000) {
      waiting.resolve();
      return;
    }
    if (access.accessibility === "denied" || (name === "desktop_screenshot" && access.screenRecording === "denied"))
      return {
        isError: true,
        content: [],
        structuredContent: { ok: false, error: { code: "PERM_DENIED", message: "Access revoked" } },
      };
    if (name === "desktop_snapshot" && args.window_id === "10") {
      const seq = calls.filter((item) => item.name === "desktop_snapshot").length;
      const snapshot_id = "s" + seq;
      const children = ["7", "×", "6", "=", "duplicate", "duplicate"].map((name, index) => ({
        name,
        role: "button",
        ref_id: "@" + snapshot_id + ":e" + (index + 1),
      }));
      return {
        content: [],
        structuredContent: {
          ok: true,
          data: {
            snapshot_id,
            complete: true,
            window: { id: "10", app_name: "Calculator" },
            tree: { role: "window", children },
          },
        },
      };
    }
    if (name === "desktop_click" && args.ref_id === "@stale:e1") {
      return {
        isError: true,
        content: [],
        structuredContent: {
          ok: false,
          error: {
            code: "STALE_REF",
            message: "Take a new snapshot",
            disposition: { delivery: "unknown", retry: "unsafe" },
            details: { retryable: false },
          },
        },
      };
    }
    if (name === "desktop_screenshot")
      return {
        structuredContent: { ok: true, data: { width: 200, height: 120, path: "/private/file.png" } },
        content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }],
      };
    return { structuredContent: { ok: true, data: { name } }, content: [] };
  };
  let starts = 0;
  const permissions: string[] = [];
  const captures: Uint8Array[] = [];
  const host: DesktopHost = {
    async publishScreenshot(bytes, signal) {
      signal.throwIfAborted();
      captures.push(bytes);
      return { workspace_path: "screenshots/view.png" };
    },
    permissionRequired(permission) {
      permissions.push(permission);
    },
    async start() {
      starts++;
      const stopped = Promise.withResolvers<{ exitCode: number }>();
      let out!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          out = controller;
        },
      });
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        stops++;
        out.close();
        stopped.resolve({ exitCode: 0 });
      };
      return {
        stdout,
        wait: () => stopped.promise,
        kill: async () => end(),
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            const request = JSON.parse(new TextDecoder().decode(chunk));
            if (request.method.startsWith("notifications/")) return;
            if (request.method === "tools/call") calls.push(request.params);
            const result =
              request.method === "initialize"
                ? { serverInfo: { name: "agent-desktop", version } }
                : reply(request.params.name, request.params.arguments);
            if (result)
              out.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"));
          },
          close: end,
        }),
      };
    },
  };
  const resources = new AsyncDisposableStack();
  const session = desktopExtension.activate(host, resources, lifetime.signal);
  const tools = Object.fromEntries(desktopExtension.tools.map((tool) => [tool.name, tool]));
  const call = async (name: string, input: Record<string, unknown> = {}) =>
    tools[name]!.execute(input, session, lifetime.signal, {});
  return {
    resources,
    captures,
    permissions,
    calls,
    tools,
    call,
    waiting,
    lifetime,
    starts: () => starts,
    stops: () => stops,
  };
}
