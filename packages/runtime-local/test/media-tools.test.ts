import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMediaToolManifests } from "@repo/agent-plugins/media";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalSessionSnapshot } from "../contracts/bridge.generated";
import { persistRemoteMedia, resolveLocalMediaReferences } from "../src/runtime/media-tools";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("local media references", () => {
  it("resolves an uploaded audio attachment for video generation and rejects it for image generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "desktop-media-reference-"));
    temporaryDirectories.push(root);
    const workspace = join(root, "workspace");
    const attachmentRoot = join(root, "attachments");
    await Promise.all([mkdir(workspace), mkdir(attachmentRoot)]);
    const path = join(attachmentRoot, "reference.wav");
    const bytes = Buffer.from("RIFF-reference-audio");
    await writeFile(path, bytes);
    const sessionSnapshot = { workspace, messages: [] } as unknown as LocalSessionSnapshot;

    await expect(
      resolveLocalMediaReferences(sessionSnapshot, [path], ["image/", "video/", "audio/"], attachmentRoot),
    ).resolves.toEqual([
      {
        path: await realpath(path),
        filename: "reference.wav",
        mediaType: "audio/wav",
        sizeBytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ]);
    await expect(resolveLocalMediaReferences(sessionSnapshot, [path], ["image/"], attachmentRoot)).rejects.toThrow(
      "不适用于当前工具",
    );
  });
});

it("waits for every download and returns successful images in prompt order if one download fails", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "media-batch-")));
  temporaryDirectories.push(workspace);
  const session = { workspace, turnId: "turn" } as LocalSessionSnapshot;
  const download = vi.fn(async (url: URL) =>
    url.pathname === "/2" ? new Response(null, { status: 503 }) : new Response(url.pathname),
  );
  vi.stubGlobal("fetch", download);
  const [images] = createMediaToolManifests({
    generateImages: (input, options) =>
      persistRemoteMedia(
        session,
        "a".repeat(64),
        {
          kind: "image",
          count: 3,
          failed: 0,
          files: [1, 2, 3].map((id) => ({
            filename: id + ".png",
            mediaType: "image/png",
            url: "https://example.org/" + id,
          })),
        },
        input,
        options.abortSignal,
      ),
    generateVideo: async () => {
      throw new Error("unexpected video");
    },
  });
  const output = await images.tool!.execute!(
    { prompts: ["1", "2", "3"], resolution: "2K", aspect_ratio: "16:9", reference_paths: [] },
    { toolCallId: "images", messages: [], context: {} },
  );
  expect(output).toMatchObject({
    ok: false,
    status: "partial",
    data: { files: [{ filename: "1.png" }, { filename: "3.png" }] },
    error: { details: { requested: 3, published: 2 } },
  });
  const directory = join(workspace, "generated-media", "turn", "a".repeat(16));
  expect(await readdir(directory)).toEqual(["1.png", "3.png"]);
  expect(await readFile(join(directory, "3.png"), "utf8")).toBe("/3");
  expect(download).toHaveBeenCalledTimes(3);
});

it("does not write a mismatched result or publish a temporary file after cancellation at EOF", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "media-cancel-")));
  temporaryDirectories.push(workspace);
  const session = { workspace, turnId: "turn" } as LocalSessionSnapshot;
  const request = { prompts: ["1"], resolution: "2K" as const, aspect_ratio: "16:9" as const, reference_paths: [] };
  const cancel = new AbortController();
  const download = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.close();
            cancel.abort();
          },
        }),
      ),
  );
  vi.stubGlobal("fetch", download);
  const files = [{ filename: "image.png", mediaType: "image/png", url: "https://example.org/image" }];
  const ref = "a".repeat(64);
  await expect(persistRemoteMedia(session, ref, { kind: "video", files, durationSeconds: 3 }, request)).rejects.toThrow(
    "错误的媒体类型",
  );
  expect(download).not.toHaveBeenCalled();
  expect(await readdir(workspace)).toEqual([]);
  await expect(
    persistRemoteMedia(session, ref, { kind: "image", files, count: 1, failed: 0 }, request, cancel.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await readdir(join(workspace, "generated-media", "turn", ref.slice(0, 16)))).toEqual([]);
});

it("rejects a private generation URL before any request or publication", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "media-private-")));
  temporaryDirectories.push(workspace);
  const download = vi.fn(async () => new Response("private"));
  vi.stubGlobal("fetch", download);
  const files = [{ filename: "image.png", mediaType: "image/png", url: "http://127.0.0.1/image" }];
  const ref = "a".repeat(64);
  await expect(
    persistRemoteMedia(
      { workspace, turnId: "turn" } as LocalSessionSnapshot,
      ref,
      { kind: "image", files, count: 1, failed: 0 },
      { prompts: ["1"], resolution: "2K", aspect_ratio: "16:9", reference_paths: [] },
    ),
  ).rejects.toThrow();
  expect(download).not.toHaveBeenCalled();
  expect(await readdir(join(workspace, "generated-media", "turn", ref.slice(0, 16)))).toEqual([]);
});
