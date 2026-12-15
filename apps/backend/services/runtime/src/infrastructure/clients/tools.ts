import {
  submitMedia,
  cancelMedia,
  remoteMediaResultSchema,
  remoteMediaRequestSchema,
  rejectedResponseMessage,
  type RemoteMediaResult,
  type RemoteMediaRequest,
} from "@repo/platform-client/tools";
import { type WebSearchInput, webSearchOutputSchema } from "@repo/runtime-core";

import { getServerSettings } from "../../config/server.js";
import type { ToolGrant } from "../provider/capability.js";
import { storageClient } from "./storage.js";

export type GeneratedTaskFile = RemoteMediaResult["files"][number];
function transport(actor: ToolGrant) {
  const settings = getServerSettings();
  return async (path: string, init: RequestInit) => {
    if (!path.startsWith("/api/tools-server/")) throw new Error("invalid tool endpoint");
    const headers = new Headers(init.headers);
    headers.set("X-Caller-Service", "runtime");
    headers.set("X-Internal-Token", settings.internalApiToken);
    headers.set("X-Tool-Grant", actor);
    return fetch(settings.toolsServiceUrl + path.slice("/api/tools-server".length), {
      ...init,
      headers,
      redirect: "error",
    });
  };
}
export async function search(actor: ToolGrant, input: WebSearchInput, signal?: AbortSignal) {
  const r = await transport(actor)("/api/tools-server/search", {
    method: "POST",
    body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" },
    signal,
  });
  if (!r.ok) throw new Error(await rejectedResponseMessage(r));
  return webSearchOutputSchema.parse(await r.json());
}

export async function runMedia(
  actor: ToolGrant,
  operation: Omit<RemoteMediaRequest, "references">,
  sources: Array<{ assetId: string; revisionId: string; mediaType: string }>,
  signal: AbortSignal = new AbortController().signal,
) {
  const send = transport(actor);
  const storage = storageClient();
  const paths = [...new Set(operation.input.reference_paths)];
  const references = await Promise.all(
    sources.map(async (source, index) => {
      const meta = await storage.describeRevision({ assetId: source.assetId, revisionId: source.revisionId });
      return {
        path: paths[index],
        filename: meta.filename,
        mediaType: meta.mediaType,
        sha256: meta.sha256,
        sizeBytes: meta.sizeBytes,
      };
    }),
  );
  const request = remoteMediaRequestSchema.parse({ ...operation, references });
  try {
    const response = await submitMedia(send, request, signal, async (ref, index, url, signal) => {
      if (!/^\/api\/storage-server\/upload-sessions\/[\da-f-]+\/content\?/.test(url))
        throw new Error("invalid upload URL");
      const body = await storage.content({ ...sources[index], signal });
      const init: RequestInit & { duplex: "half" } = {
        method: "PUT",
        body,
        duplex: "half",
        headers: { "Content-Type": ref.mediaType },
        signal,
        redirect: "error",
      };
      const uploaded = await fetch(
        getServerSettings().storageServiceUrl + url.slice("/api/storage-server".length),
        init,
      );
      if (!uploaded.ok) throw new Error(await rejectedResponseMessage(uploaded));
      await uploaded.body?.cancel();
    });
    if (!response.ok) throw new Error(await rejectedResponseMessage(response));
    return remoteMediaResultSchema.parse(await response.json());
  } catch (error) {
    if (signal.aborted) await cancelMedia(send, { tool: operation.tool, ownerRef: operation.ownerRef });
    throw error;
  }
}
