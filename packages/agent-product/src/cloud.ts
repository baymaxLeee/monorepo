import type { BrowserSandbox } from "@repo/agent-plugins/browser";

import { browser } from "./browser.js";
import { createProductCatalog } from "./plugins.js";

export { browser };
export const cloudCatalog = createProductCatalog<BrowserSandbox>("cloud", {
  browser: { manifest: browser.manifest, mount: (port) => browser.mount(() => port) },
});
