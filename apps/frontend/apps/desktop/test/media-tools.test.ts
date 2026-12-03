import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalSessionSnapshot } from "../contracts/bridge.generated";
import { resolveLocalMediaReferences } from "../electron/runtime/media-tools";

const temporaryDirectories: string[] = [];

afterEach(async () => {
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
