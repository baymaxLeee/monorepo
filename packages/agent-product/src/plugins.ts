import { definePlugin } from "@repo/agent-plugins";
import resources from "@repo/agent-product/resources";
import { browserExtension } from "@repo/browser";

export const browser = definePlugin(resources.bundled.browser, browserExtension);
