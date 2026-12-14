import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename } from "node:path";

import type { LocalUserMessagePart } from "../contracts/bridge.generated";
import type { LocalClient } from "./client";
import { MAX_FILE_BYTES } from "./local-user-message";
import { localFileMediaType } from "./runtime/media-types";

export { MAX_FILE_BYTES, MAX_FILE_PARTS } from "./local-user-message";
export { localFileMediaType } from "./runtime/media-types";

// Only call after a user has selected this specific file. The worker verifies
// control directories and owns the mapping from a project path to a reference.
export async function prepareAttachment(path: string) {
  const filename = basename(path);
  const selected = await lstat(path);
  if (!selected.isFile() || selected.nlink !== 1) throw new Error("请选择普通文件");
  if (selected.size > MAX_FILE_BYTES) throw new Error("本地附件不能超过 10 MiB");
  return async (client: LocalClient, id: string): Promise<LocalUserMessagePart> => {
    let ref = await client.call<string | null>("workspaceFilePath", { id, path });
    if (ref === null) {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await file.stat();
        if (!actual.isFile() || selected.dev !== actual.dev || selected.ino !== actual.ino || actual.nlink !== 1)
          throw new Error("所选文件已变化，请重新选择");
        const bytes = await file.readFile();
        if (bytes.length > MAX_FILE_BYTES) throw new Error("本地附件不能超过 10 MiB");
        ref = await client.call<string>("importAttachment", { id, filename, bytes });
      } finally {
        await file.close();
      }
    }
    return { type: "file", ref, filename, mediaType: localFileMediaType(filename, true).split(";")[0]! };
  };
}
