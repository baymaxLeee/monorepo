import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";

import type { BrowserTabEvents } from "@repo/agent-plugins/browser";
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
export async function observeChromeTabs(endpoint: string) {
  const path = "/devtools/browser/" + randomUUID();
  let controller: WebSocket | undefined;
  let chrome: WebSocket | undefined;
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
    chrome?.terminate();
  }
  server.on("connection", (client) => {
    controller = client;
    server.close();
    client.pause();
    const upstream = (chrome = new WebSocket(endpoint, { perMessageDeflate: false }));
    for (const socket of [client, upstream]) {
      socket.once("error", close);
      socket.once("close", close);
    }
    upstream.once("open", () => client.resume());
    client.on("message", (data, binary) => upstream.send(data, { binary }));
    upstream.on("message", (data, binary) => {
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
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法监听本机 Chrome 连接。");
  return {
    endpoint: "ws://127.0.0.1:" + address.port + path,
    observeTabs(listener: BrowserTabEvents) {
      tabs = listener;
    },
    close,
  };
}
