import type { BrowserSandbox } from "@repo/agent-plugins/browser";

import { browser } from "./browser.js";

export interface SharedPorts {
  browser: BrowserSandbox;
}

export const sharedPlugins = {
  browser: { manifest: browser.manifest, mount: (ports: SharedPorts) => browser.mount(() => ports.browser) },
};
