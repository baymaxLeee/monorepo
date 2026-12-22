import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { localCatalog } from "@repo/agent-product/local";

import { MAX_FILE_BYTES } from "../local-user-message";
import { within } from "../sandboxing/path";
import type { WorkspaceDirectory } from "../workspace-grants";
import { LocalBrowserSandbox } from "./browser";
import { findUserChrome } from "./chrome";
import { MacDesktopHost } from "./desktop";
import type { LocalSessionOptions } from "./session-manager";

export function mountLocalPlugins(
  snapshot: ResolvedTurnPluginSnapshot,
  sessionId: string,
  options: Pick<LocalSessionOptions, "fileWorker" | "supervisor" | "controlDirectories" | "emit">,
  workspace: WorkspaceDirectory,
) {
  const directory = dirname(options.fileWorker);
  const scope = { workspace: workspace.root, controlDirectories: options.controlDirectories };
  return localCatalog.mount(snapshot, {
    get browser() {
      return new LocalBrowserSandbox({
        ...scope,
        binary: join(directory, "agent-browser"),
        findChrome: findUserChrome,
        supervisor: options.supervisor,
      });
    },
    get report() {
      return {
        binary: join(directory, "lark-cli"),
        identity: { as: "user" as const, home: homedir(), supervisor: options.supervisor },
        async read(relative: string, signal: AbortSignal) {
          signal.throwIfAborted();
          await workspace.verify();
          const path = join(workspace.root, relative);
          if (
            !within(workspace.root, path) ||
            scope.controlDirectories.some((p) => within(p, path)) ||
            (await realpath(path)) !== path
          )
            throw new Error("Invalid report source");
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await file.stat({ bigint: true });
            if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_FILE_BYTES)
              throw new Error("Invalid report file");
            const bytes = await file.readFile({ signal });
            const named = await lstat(path, { bigint: true });
            if (
              named.dev !== stat.dev ||
              named.ino !== stat.ino ||
              named.nlink !== 1n ||
              (await realpath(path)) !== path
            )
              throw new Error("Invalid report source");
            await workspace.verify();
            return bytes;
          } finally {
            await file.close();
          }
        },
      };
    },
    get desktop() {
      return new MacDesktopHost(directory, scope, (permission) =>
        options.emit({ type: "desktop-permission-required", sessionId, permission }),
      );
    },
  });
}
