import { definePlugin } from "@repo/agent-plugins";
import type { BrowserSandbox } from "@repo/agent-plugins/browser";
import { inspectionExtension, type ReportHost } from "@repo/agent-plugins/doubaowork-i18n";
import resources from "@repo/agent-product/resources";

import { browser } from "./browser.js";

export interface SharedPorts {
  browser: BrowserSandbox;
  report?: ReportHost;
}

export const inspection = definePlugin(resources.shared["doubaowork-i18n"].source, inspectionExtension);

export const sharedPlugins = {
  browser: { manifest: browser.manifest, mount: (ports: SharedPorts) => browser.mount(() => ports.browser) },
  "doubaowork-i18n": {
    manifest: inspection.manifest,
    mount: (ports: SharedPorts) => inspection.mount(() => ports.report),
  },
};
