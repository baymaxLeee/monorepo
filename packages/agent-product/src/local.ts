import { definePlugin } from "@repo/agent-plugins";
import { desktopExtension, type DesktopHost } from "@repo/agent-plugins/desktop";
import resources from "@repo/agent-product/resources";

import { createProductCatalog } from "./plugins.js";
import { sharedPlugins, type SharedPorts } from "./shared-plugins.js";

export { browser } from "./browser.js";
export const desktop = definePlugin(resources.local.desktop.source, desktopExtension);
export const localCatalog = createProductCatalog<SharedPorts & { desktop: DesktopHost }>("local", {
  ...sharedPlugins,
  desktop: { manifest: desktop.manifest, mount: (ports) => desktop.mount(() => ports.desktop) },
});
