import { isIP } from "node:net";

import { getSharedGuardedDispatcher, isSafeIpAddress } from "guarded-fetch";

const maxBytes = 512 * 1024 * 1024;

// No credentials, platform headers, redirects or caller-supplied dispatcher on this path.
export async function downloadMedia(
  source: string,
  signal: AbortSignal | undefined,
  write: (body: ReadableStream<Uint8Array>) => Promise<void>,
): Promise<number> {
  signal?.throwIfAborted();
  const url = new URL(source);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    /(^|\.)(localhost|internal|local)$/.test(host) ||
    (isIP(host) && (host.startsWith("::ffff:") || !isSafeIpAddress(host)))
  )
    throw new Error("generated media requires a public HTTP(S) URL without credentials");

  // Validate the addresses used by the connector, including every new connection in the pool.
  // Node and the installed Undici declare different overloads for Dispatcher.compose.
  const init = {
    dispatcher: getSharedGuardedDispatcher() as unknown as RequestInit["dispatcher"],
    signal,
    redirect: "error" as const,
  };
  const response = await fetch(url, init);
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    if (!response.ok || !response.body) throw new Error(`generated media download failed: ${response.status}`);
    throw new Error("generated media exceeds the 512 MiB limit");
  }
  let bytes = 0;
  const content = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new Error("generated media exceeds the 512 MiB limit");
        controller.enqueue(chunk);
      },
    }),
    { signal },
  );
  try {
    await write(content);
    signal?.throwIfAborted();
    return bytes;
  } finally {
    await content.cancel().catch(() => {});
  }
}
