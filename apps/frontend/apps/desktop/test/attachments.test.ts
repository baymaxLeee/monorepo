import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveAttachmentReference } from "../electron/runtime/attachments";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "desktop-attachment-")));
  roots.push(root);
  const workspace = join(root, "workspace");
  const attachmentRoot = join(root, "attachments", "session");
  const control = join(workspace, ".runtime");
  await Promise.all([mkdir(workspace), mkdir(attachmentRoot, { recursive: true })]);
  await mkdir(control);
  return { root, workspace, attachmentRoot, control };
}

describe("attachment admission", () => {
  it("canonicalizes only current-workspace and current-session files", async () => {
    const f = await fixture();
    const workspaceFile = join(f.workspace, "image.png");
    const storedFile = join(f.attachmentRoot, "stored.png");
    await Promise.all([writeFile(workspaceFile, "workspace"), writeFile(storedFile, "stored")]);

    const capturedWorkspaceFile = await resolveAttachmentReference({
      attachmentRoot: f.attachmentRoot,
      protectedPaths: [f.control],
      ref: "image.png",
      workspace: f.workspace,
    });
    expect(capturedWorkspaceFile).toContain(f.attachmentRoot);
    await expect(readFile(capturedWorkspaceFile, "utf8")).resolves.toBe("workspace");
    await expect(
      resolveAttachmentReference({
        attachmentRoot: f.attachmentRoot,
        protectedPaths: [f.control],
        ref: storedFile,
        workspace: f.workspace,
      }),
    ).resolves.toBe(await realpath(storedFile));

    const outside = join(f.root, "outside.png");
    await writeFile(outside, "outside");
    await expect(
      resolveAttachmentReference({
        attachmentRoot: f.attachmentRoot,
        protectedPaths: [f.control],
        ref: outside,
        workspace: f.workspace,
      }),
    ).rejects.toThrow("本地附件不属于当前会话或工作区");
  });

  it("rejects protected, linked, and oversized files before journal admission", async () => {
    const f = await fixture();
    const protectedFile = join(f.control, "secret.png");
    await writeFile(protectedFile, "secret");
    await expect(
      resolveAttachmentReference({
        attachmentRoot: f.attachmentRoot,
        protectedPaths: [f.control],
        ref: protectedFile,
        workspace: f.workspace,
      }),
    ).rejects.toThrow("不能引用桌面运行时的控制文件");

    const linked = join(f.workspace, "linked.png");
    await link(protectedFile, linked);
    await expect(
      resolveAttachmentReference({
        attachmentRoot: f.attachmentRoot,
        protectedPaths: [],
        ref: linked,
        workspace: f.workspace,
      }),
    ).rejects.toThrow("请选择普通文件");

    const oversized = join(f.workspace, "oversized.png");
    await writeFile(oversized, Buffer.alloc(10 * 1024 * 1024 + 1));
    await expect(
      resolveAttachmentReference({
        attachmentRoot: f.attachmentRoot,
        protectedPaths: [],
        ref: oversized,
        workspace: f.workspace,
      }),
    ).rejects.toThrow("本地附件不能超过 10 MiB");
  });
});
