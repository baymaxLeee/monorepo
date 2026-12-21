import { definePlugin } from "@repo/agent-plugins";
import { browserExtension } from "@repo/agent-plugins/browser";
import resources from "@repo/agent-product/resources";

export const browser = definePlugin(resources.shared.browser.source, browserExtension);
