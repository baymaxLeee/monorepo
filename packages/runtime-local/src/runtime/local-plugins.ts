import {
  resolveTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { localCatalog } from "@repo/agent-product/local";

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
