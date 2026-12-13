import type { DesktopBridge } from "./generated/desktop";
export type {
  DesktopBridge,
  InstalledLocalPlugin,
  LocalEvent,
  LocalDirectoryEntry,
  LocalFile,
  LocalUserMessagePart,
  LocalSessionSnapshot,
  LocalSessionSummary,
  LocalSessionPage,
  SessionListQuery,
  LocalStream,
} from "./generated/desktop";

export function getDesktopBridge(): DesktopBridge | null {
  const bridge = (globalThis as typeof globalThis & { desktop?: DesktopBridge }).desktop;
  return bridge?.version === 16 ? bridge : null;
}
