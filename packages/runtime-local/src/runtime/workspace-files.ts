import { createHash } from "node:crypto";
import { basename, isAbsolute, relative } from "node:path";

import { chatDataPartSchemas, workspaceMediaType } from "@repo/runtime-core";

export function localWorkspaceFile(input: {
  root: string;
  path: string;
  sha256: string;
  updated: boolean;
  mediaType?: string;
}) {
  if (!isAbsolute(input.path) || !/^[a-f0-9]{64}$/u.test(input.sha256)) return;
  const path = relative(input.root, input.path);
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return;
  const filename = basename(path);
  return chatDataPartSchemas.file.safeParse({
    file_id: createHash("sha256")
      .update(JSON.stringify([input.root, path]))
      .digest("hex")
      .slice(0, 32),
    filename,
    title: filename,
    media_type: input.mediaType ?? workspaceMediaType(filename),
    workspace_path: path,
    etag: `"${input.sha256.slice(0, 32)}"`,
    updated: input.updated,
  }).data;
}
