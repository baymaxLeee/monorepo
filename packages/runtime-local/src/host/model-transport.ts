import { classifyModelNetworkFailure } from "@repo/runtime-core";
import { z } from "zod";

import { modelRequestMaxBytes } from "../../contracts/inference.generated";
import type { ModelFrame, TransportRequest } from "../worker-protocol";
import type { FetchApi } from "./platform-bridge";

export async function openModelStream(
  fetchApi: FetchApi,
  message: Extract<TransportRequest, { type: "model-start" }>,
  signal: AbortSignal,
  send: (frame: ModelFrame) => void,
  onRead: (read: () => Promise<void>) => void,
  release: () => void,
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const finish = () => {
    signal.removeEventListener("abort", finish);
    release();
    void reader?.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", finish, { once: true });
  const fail = (error: unknown) => {
    send({ failure: classifyModelNetworkFailure(error) ?? "incomplete_stream" });
    finish();
  };
  try {
    const { body, providerId, binding } = z
      .object({
        body: z.string(),
        providerId: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
        binding: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(message);
    if (Buffer.byteLength(body) > modelRequestMaxBytes) {
      send({ status: 413 });
      finish();
      return;
    }
    const response = await fetchApi(`/api/ai-gateway-server/models/${providerId}/responses`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", "If-Match": `"${binding}"` },
      signal,
    });
    if (signal.aborted) {
      await response.body?.cancel();
      return;
    }
    if (!response.body) {
      send({ status: response.ok ? 502 : response.status });
      finish();
      return;
    }
    reader = response.body.getReader();
    const source = reader;
    let reading = false;
    onRead(async () => {
      if (reading) return;
      reading = true;
      try {
        const { done, value } = await source.read();
        send(done ? { done: true } : { done: false, value });
        if (done) finish();
      } catch (error) {
        fail(error);
      } finally {
        reading = false;
      }
    });
    send({
      status: response.status,
      body: true,
      contentType: response.headers.get("content-type"),
      retryAfter: response.headers.get("retry-after"),
    });
  } catch (error) {
    fail(error);
  }
}
