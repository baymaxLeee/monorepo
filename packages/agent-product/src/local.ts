import { definePlugin } from "@repo/agent-plugins";
import type { BrowserSandbox } from "@repo/agent-plugins/browser";
import { desktopExtension, type DesktopHost } from "@repo/agent-plugins/desktop";
import resources from "@repo/agent-product/resources";

import { browser } from "./browser.js";
import { createProductCatalog } from "./plugins.js";

export { browser };
export const desktop = definePlugin(resources.local.desktop.source, desktopExtension);
export const localCatalog = createProductCatalog<{ browser: BrowserSandbox; desktop: DesktopHost }>("local", {
  browser: { manifest: browser.manifest, mount: (ports) => browser.mount(() => ports.browser) },
  desktop: { manifest: desktop.manifest, mount: (ports) => desktop.mount(() => ports.desktop) },
});
