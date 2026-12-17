import { requestSearch, rejectedResponseMessage, type ToolsTransport } from "@repo/platform-client/tools";
import { webSearchInputSchema } from "@repo/runtime-core";
import { z } from "zod";

import type { LocalEvent } from "../../contracts/bridge.generated";
import { pluginActivation } from "../session-commands";
import type { PlatformRequest, TransportRequest, TransportResponse } from "../worker-protocol";
import { mediaTransport } from "./media-transport";
import { openModelStream } from "./model-transport";

export type FetchApi = (path: string, init?: RequestInit) => Promise<Response>;
type ActiveRequest = {
  controller: AbortController;
  read?: () => Promise<void>;
  cancel?: () => Promise<unknown>;
};
const config = z.object({ providerId: z.string().min(1).max(32) });
const plugins = z.strictObject({ activations: z.array(pluginActivation) });

export class PlatformBridge {
  private readonly requests = new Map<string, ActiveRequest>();
  private readonly cleanup = new Set<Promise<Error | undefined>>();
  private readonly lifetime = new AbortController();
  private readonly tools: ToolsTransport = (path, init) => this.fetchApi("/api/tools-server" + path, init);

  constructor(
    private readonly fetchApi: FetchApi,
    private readonly emit: (event: LocalEvent) => void,
  ) {}

  handle(message: TransportRequest, reply: (response: TransportResponse) => void) {
    const { id } = message;
    if (message.type === "model-read") {
      void this.requests.get(id)?.read?.();
      return;
    }
    if (message.type === "request-cancel") {
      const active = this.requests.get(id);
      if (active) this.cancel(active);
      return;
    }
    const active: ActiveRequest = { controller: new AbortController() };
    this.requests.set(id, active);
    const current = () => this.requests.get(id) === active;
    const finish = () => {
      if (current()) this.requests.delete(id);
    };
    const send = (response: TransportResponse) => {
      if (current() && !active.controller.signal.aborted) reply(response);
    };
    if (message.type === "model-start") {
      void openModelStream(
        this.fetchApi,
        message,
        active.controller.signal,
        (frame) => send({ type: "model-response", id, ...frame }),
        (read) => {
          active.read = read;
        },
        finish,
      );
      return;
    }
    void this.request(message, active)
      .then(async (response) => {
        if (response.ok) send({ type: "response", id, result: await response.json() });
        else
          send({
            type: "response",
            id,
            error: await rejectedResponseMessage(response),
            ...((message.method === "config" || message.method === "plugins") && { capabilityStatus: response.status }),
          });
      })
      .catch((error: unknown) =>
        send({ type: "response", id, error: error instanceof Error ? error.message : "本地平台请求失败" }),
      )
      .finally(finish);
  }

  // Acquire credentials inside the asynchronous boundary. A failing lookup
  // rejects just this request, including when it throws before returning a promise.
  private async request(request: PlatformRequest, active: ActiveRequest): Promise<Response> {
    const signal = active.controller.signal;
    switch (request.method) {
      case "config": {
        const { providerId } = config.parse(request.payload);
        return this.fetchApi(`/api/ai-gateway-server/models/${encodeURIComponent(providerId)}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
      }
      case "plugins":
        return this.fetchApi("/api/admin-server/agent-plugins/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(plugins.parse(request.payload)),
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
      case "web-search":
        return requestSearch(this.tools, webSearchInputSchema.parse(request.payload), signal);
      case "media": {
        const media = mediaTransport(this.fetchApi, this.tools, request.payload);
        active.cancel = () => media.cancel(this.lifetime.signal);
        return media.submit(signal);
      }
      default:
        throw new Error("未知本地运行时请求");
    }
  }

  private cancel(request: ActiveRequest) {
    if (request.controller.signal.aborted) return;
    if (request.cancel) {
      // HTTP completion can precede the separate cancellation acknowledgement.
      const confirmation = request.cancel().then(
        () => undefined,
        () => {
          const message = "媒体任务取消未确认，请核对生成状态";
          console.warn(message);
          this.emit({ type: "runtime-error", message });
          return new Error(message);
        },
      );
      this.cleanup.add(confirmation);
      void confirmation.then(() => this.cleanup.delete(confirmation));
    }
    request.controller.abort();
  }

  cancelAll() {
    for (const request of this.requests.values()) this.cancel(request);
    this.requests.clear();
  }
  async drain() {
    const results = await Promise.all(this.cleanup);
    return results.find((result) => result instanceof Error);
  }
  dispose() {
    this.lifetime.abort();
  }
}
