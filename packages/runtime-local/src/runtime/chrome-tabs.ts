import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";

import { BrowserUnavailableError, type BrowserTabEvents } from "@repo/agent-plugins/browser";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

const created = z.object({
  method: z.literal("Target.targetCreated"),
  params: z.object({
    targetInfo: z.object({ type: z.literal("page"), openerId: z.string().min(1), targetId: z.string().min(1) }),
  }),
});
const destroyed = z.object({
  method: z.literal("Target.targetDestroyed"),
  params: z.object({ targetId: z.string().min(1) }),
});
const changed = z.object({
  method: z.literal("Target.targetInfoChanged"),
  params: z.object({ targetInfo: z.object({ type: z.literal("page"), targetId: z.string().min(1), url: z.string() }) }),
});
const tabEvent = z.discriminatedUnion("method", [created, changed, destroyed]);

// The pinned controller omits openerId from tab_list. Observe Chrome's discovery
// events on its existing connection, without a second authorization or CDP client.
export async function observeChromeTabs(endpoint: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const path = "/devtools/browser/" + randomUUID();
  let controller: WebSocket | undefined;
  const chrome = new WebSocket(endpoint, { perMessageDeflate: false });
  let closed = false;
  let tabs: BrowserTabEvents | undefined;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      !controller && req.headers.origin === undefined && req.url === path,
  });
  function close() {
    if (closed) return;
    closed = true;
    if (!controller) server.close();
    controller?.terminate();
    chrome.terminate();
  }
  chrome.on("error", close);
  chrome.once("close", close);
  // agent-browser probes immediately after connecting. Wait for Chrome's user
  // confirmation before handing the controller a socket and starting its probe.
  try {
    await Promise.all([once(server, "listening", { signal }), once(chrome, "open", { signal })]);
  } catch {
    close();
    signal.throwIfAborted();
    throw new BrowserUnavailableError(
      "无法连接现有 Chrome。本轮浏览器已停止。请检查 chrome://inspect/#remote-debugging 并在新一轮中确认连接。",
    );
  }
  server.on("connection", (client) => {
    controller = client;
    server.close();
    client.once("error", close);
    client.once("close", close);
    client.on("message", (data, binary) => chrome.send(data, { binary }));
    chrome.on("message", (data, binary) => {
      if (!binary && Buffer.isBuffer(data) && data.includes('"Target.target')) {
        let event: unknown;
        try {
          event = JSON.parse(data.toString());
        } catch {
          close();
          return;
        }
        const change = tabEvent.safeParse(event).data;
        if (change?.method === "Target.targetCreated") {
          const { openerId, targetId } = change.params.targetInfo;
          tabs?.opened(openerId, targetId);
        } else if (change?.method === "Target.targetInfoChanged") {
          const { targetId, url } = change.params.targetInfo;
          if (url && url !== "about:blank") tabs?.navigated(targetId);
        } else if (change) tabs?.closed(change.params.targetId);
      }
      client.send(data, { binary });
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    close();
    throw new Error("无法监听本机 Chrome 连接。");
  }
  return {
    endpoint: "ws://127.0.0.1:" + address.port + path,
    get closed() {
      return closed;
    },
    observeTabs(listener: BrowserTabEvents) {
      tabs = listener;
    },
    close,
  };
}
