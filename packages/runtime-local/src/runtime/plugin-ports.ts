import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { localCatalog } from "@repo/agent-product/local";

import { MAX_FILE_BYTES } from "../local-user-message";
import { within } from "../sandboxing/path";
import { LocalBrowserSandbox } from "./browser";
import { findUserChrome } from "./chrome";
import { MacDesktopHost } from "./desktop";
import type { LocalSessionOptions } from "./session-manager";

export function mountLocalPlugins(
  snapshot: ResolvedTurnPluginSnapshot,
  session: { id: string; workspace: string },
  options: Pick<LocalSessionOptions, "fileWorker" | "supervisor" | "controlDirectories" | "emit">,
) {
  const directory = dirname(options.fileWorker);
  const scope = { workspace: session.workspace, controlDirectories: options.controlDirectories };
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
          const root = await realpath(session.workspace);
          const path = join(root, relative);
          if (
            !within(root, path) ||
            scope.controlDirectories.some((p) => within(p, path)) ||
            (await realpath(path)) !== path
          )
            throw new Error("Invalid report source");
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES)
              throw new Error("Invalid report file");
            return await file.readFile({ signal });
          } finally {
            await file.close();
          }
        },
      };
    },
    get desktop() {
      return new MacDesktopHost(directory, scope, (permission) =>
        options.emit({ type: "desktop-permission-required", sessionId: session.id, permission }),
      );
    },
  });
}
