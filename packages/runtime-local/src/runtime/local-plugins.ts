import {
  definePlugin,
  resolveTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { desktopExtension } from "@repo/agent-plugins/desktop";
import { browser, createProductCatalog } from "@repo/agent-product";
import resources from "@repo/agent-product/resources";

export { browser };
export const desktop = definePlugin(resources.local.desktop.source, desktopExtension);
export const localCatalog = createProductCatalog<{
  browser: ReturnType<Parameters<typeof browser.mount>[0]>;
  desktop: ReturnType<Parameters<typeof desktop.mount>[0]>;
}>("local", {
  browser: { manifest: browser.manifest, mount: (ports) => browser.mount(() => ports.browser) },
  desktop: { manifest: desktop.manifest, mount: (ports) => desktop.mount(() => ports.desktop) },
});

export async function defaultLocalPlugins(signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot> {
  signal.throwIfAborted();
  return localCatalog.select();
}

export function resolveLocalPlugins(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: typeof defaultLocalPlugins,
  signal: AbortSignal,
) {
  return resolveTurnPluginSnapshot(frozen, () => resolve(signal));
}
