import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { LocalPreviewRegistry } from "../electron/local-preview";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("streams an authorized range from a local binary above 10 MiB", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-preview-"));
  roots.push(root);
  const path = join(root, "movie.mp4");
  const bytes = Buffer.alloc(12 * 1024 * 1024, 0x2a);
  await writeFile(path, bytes);
  const info = await stat(path);
  const previews = new LocalPreviewRegistry();
  const url = previews.issue("session", path, "video/mp4", { device: info.dev, inode: info.ino });

  expect(url).not.toContain(path);
  const response = await previews.respond(new Request(url, { headers: { range: "bytes=10485760-10485775" } }));
  expect(response.status).toBe(206);
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  expect(response.headers.get("content-range")).toBe(`bytes 10485760-10485775/${bytes.byteLength}`);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.alloc(16, 0x2a));
  await expect(previews.respond(new Request(url, { headers: { range: "bytes=20-10" } }))).resolves.toMatchObject({
    status: 416,
  });
});

it("revokes every preview capability owned by a removed session", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-preview-"));
  roots.push(root);
  const path = join(root, "image.png");
  await writeFile(path, "image");
  const info = await stat(path);
  const previews = new LocalPreviewRegistry();
  const url = previews.issue("session", path, "image/png", { device: info.dev, inode: info.ino });
  previews.revokeSession("session");

  await expect(previews.respond(new Request(url))).resolves.toMatchObject({ status: 404 });
});

it("rejects a path whose file identity changed after capability admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-preview-"));
  roots.push(root);
  const path = join(root, "movie.mp4");
  await writeFile(path, "original");
  const admitted = await stat(path);
  const previews = new LocalPreviewRegistry();
  const url = previews.issue("session", path, "video/mp4", { device: admitted.dev, inode: admitted.ino });
  const replacement = join(root, "replacement.mp4");
  await writeFile(replacement, "replacement");
  await rename(replacement, path);

  await expect(previews.respond(new Request(url))).resolves.toMatchObject({ status: 404 });
});
