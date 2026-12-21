import {
  definePlugin,
  resolveTurnPluginSnapshot,
  createPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { browser } from "@repo/agent-product";
import resources from "@repo/agent-product/resources";
import { desktopExtension } from "@repo/desktop";

export { browser };
export const desktop = definePlugin(resources.bundled.desktop, desktopExtension);
const bundled = [browser, desktop];

export async function defaultLocalPlugins(signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot> {
  signal.throwIfAborted();
  return createPluginSnapshot(bundled);
}

export function resolveLocalPlugins(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: typeof defaultLocalPlugins,
  signal: AbortSignal,
) {
  return resolveTurnPluginSnapshot(frozen, () => resolve(signal));
}
