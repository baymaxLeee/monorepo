import { browserExtension } from "@repo/browser";
import { desktopExtension } from "@repo/desktop";
import {
  canonicalDigest,
  defineExtension,
  resolveTurnPluginSnapshot,
  withExtensions,
  type PersistedTurnPluginSnapshot,
  type ResolvedTurnPluginSnapshot,
} from "@repo/runtime-core";

export const browser = defineExtension(browserExtension);
export const desktop = defineExtension(desktopExtension);
const bundled = [browser, desktop];
const snapshotId = "sha256:" + canonicalDigest(bundled.map((extension) => extension.manifest.digest));

export async function defaultLocalPlugins(signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot> {
  signal.throwIfAborted();
  return withExtensions(
    {
      schemaVersion: 1,
      snapshotId,
      snapshotDigest: "sha256:" + canonicalDigest([]),
      plugins: [],
      connectionGrants: [],
    },
    bundled,
  );
}

export function resolveLocalPlugins(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: typeof defaultLocalPlugins,
  signal: AbortSignal,
) {
  return resolveTurnPluginSnapshot(frozen, [], () => resolve(signal));
}
