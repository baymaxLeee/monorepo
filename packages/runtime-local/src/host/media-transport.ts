import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";

import {
  cancelMedia,
  mediaRequestIdentitySchema,
  remoteMediaRequestSchema,
  submitMedia,
  rejectedResponseMessage,
  type ToolsTransport,
  type RemoteMediaRequest,
} from "@repo/platform-client/tools";

import type { FetchApi } from "./platform-bridge";

export function mediaTransport(fetchApi: FetchApi, tools: ToolsTransport, payload: RemoteMediaRequest) {
  const request = remoteMediaRequestSchema.parse(payload);
  const identity = mediaRequestIdentitySchema.parse(request);
  return {
    cancel: (signal: AbortSignal) => cancelMedia(tools, identity, signal),
    submit(signal: AbortSignal) {
      return submitMedia(tools, request, signal, async (reference, _index, url, signal) => {
        const handle = await open(reference.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size !== reference.sizeBytes) {
            throw new Error(`本地参考媒体 ${reference.path} 在上传前发生变化`);
          }
          const stream = Readable.toWeb(handle.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
          const uploaded = await fetchApi(url, {
            method: "PUT",
            headers: { "Content-Type": reference.mediaType },
            body: stream,
            duplex: "half",
            signal,
          });
          if (!uploaded.ok) throw new Error(await rejectedResponseMessage(uploaded));
        } finally {
          await handle.close().catch(() => undefined);
        }
      });
    },
  };
}
