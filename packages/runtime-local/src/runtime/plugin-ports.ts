import { dirname, join } from "node:path";

import type { ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import { localCatalog } from "@repo/agent-product/local";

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
    get desktop() {
      return new MacDesktopHost(directory, scope, (permission) =>
        options.emit({ type: "desktop-permission-required", sessionId, permission }),
      );
    },
  });
}
