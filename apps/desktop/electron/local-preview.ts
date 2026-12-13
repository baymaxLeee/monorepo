import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";

import { APP_ORIGIN, LOCAL_PREVIEW_PREFIX } from "./embedded-platform";

const PREVIEW_TOKEN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

interface PreviewEntry {
  sessionId: string;
  path: string;
  mediaType: string;
  device: number;
  inode: number;
}

function requestedRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return size === 0 ? { start: 0, end: -1 } : { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  )
    return null;
  return { start, end: Math.min(requestedEnd, size - 1) };
}

export class LocalPreviewRegistry {
  readonly #entries = new Map<string, PreviewEntry>();
  readonly #tokensByResource = new Map<string, string>();

  issue(sessionId: string, path: string, mediaType: string, identity: { device: number; inode: number }): string {
    const resource = `${sessionId}\0${path}`;
    const existing = this.#tokensByResource.get(resource);
    const token = existing ?? randomUUID();
    this.#entries.set(token, { sessionId, path, mediaType, ...identity });
    this.#tokensByResource.set(resource, token);
    return `${APP_ORIGIN}${LOCAL_PREVIEW_PREFIX}${token}`;
  }

  revokeSession(sessionId: string): void {
    for (const [token, entry] of this.#entries) {
      if (entry.sessionId !== sessionId) continue;
      this.#entries.delete(token);
      this.#tokensByResource.delete(`${entry.sessionId}\0${entry.path}`);
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#tokensByResource.clear();
  }

  async respond(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Method not allowed", { status: 405 });
    const url = new URL(request.url);
    const token = url.pathname.startsWith(LOCAL_PREVIEW_PREFIX) ? url.pathname.slice(LOCAL_PREVIEW_PREFIX.length) : "";
    const entry = this.#entries.get(token);
    if (!entry || !PREVIEW_TOKEN.test(token)) return new Response("Not found", { status: 404 });
    let handle;
    try {
      handle = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== entry.device || info.ino !== entry.inode) {
        throw new Error("file identity changed");
      }
      const range = requestedRange(request.headers.get("range"), info.size);
      if (!range) {
        await handle.close();
        return new Response(null, {
          status: 416,
          headers: { "accept-ranges": "bytes", "content-range": `bytes */${info.size}` },
        });
      }
      const partial = request.headers.has("range");
      const length = range.end < range.start ? 0 : range.end - range.start + 1;
      const headers = new Headers({
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        "content-length": String(length),
        "content-type": entry.mediaType,
        "cross-origin-resource-policy": "cross-origin",
      });
      if (partial) headers.set("content-range", `bytes ${range.start}-${range.end}/${info.size}`);
      if (request.method === "HEAD" || length === 0) {
        await handle.close();
        return new Response(null, { status: partial ? 206 : 200, headers });
      }
      const body = Readable.toWeb(handle.createReadStream({ start: range.start, end: range.end, autoClose: true }));
      handle = undefined;
      return new Response(body as ReadableStream, { status: partial ? 206 : 200, headers });
    } catch {
      await handle?.close().catch(() => undefined);
      return new Response("Not found", { status: 404 });
    }
  }
}
