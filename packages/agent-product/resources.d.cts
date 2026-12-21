import type { BundledPlugin } from "@repo/agent-plugins";

declare const resources: {
  readonly bundled: { readonly browser: BundledPlugin; readonly desktop: BundledPlugin };
  readonly cloud: readonly BundledPlugin[];
};
export = resources;
