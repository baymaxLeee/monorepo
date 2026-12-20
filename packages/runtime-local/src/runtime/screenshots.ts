import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { within } from "../sandboxing/path";
import { localWorkspaceFile } from "./workspace-files";

export type ScreenshotWorkspace = { workspace: string; controlDirectories: readonly string[] };

export async function publishWorkspaceScreenshot(
  scope: ScreenshotWorkspace,
  { filename, bytes }: { filename: string; bytes: Uint8Array },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const root = await realpath(scope.workspace);
  const directory = join(root, "screenshots");
  if (
    !filename ||
    basename(filename) !== filename ||
    filename === "." ||
    filename === ".." ||
    scope.controlDirectories.some((path) => within(path, directory))
  )
    throw new Error("Invalid screenshot destination");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== directory) throw new Error("Screenshot directory must not be a symlink");
  const path = join(directory, filename);
  const file = localWorkspaceFile({
    root,
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    updated: false,
  });
  if (!file) throw new Error("Cannot publish screenshot in this workspace");
  const temporary = join(directory, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600, signal });
    signal.throwIfAborted();
    // Link only a complete file and never replace an existing destination.
    await link(temporary, path);
    return file;
  } finally {
    await rm(temporary, { force: true });
  }
}
