// The Linux helper materializes these paths in the guest mount namespace.
import type { SandboxFileSystem } from "./manager.js";

export function prepareLinuxFileSystem(fileSystem: SandboxFileSystem) {
  if (fileSystem.type === "unrestricted") return { root: "write" as const, entries: [] };
  const root = fileSystem.entries.find((entry) => entry.path === "/")?.access ?? "none";
  if (root === "deny") throw new Error("This Linux executor cannot enforce a denied filesystem root");
  return { root, entries: fileSystem.entries.filter((entry) => entry.path !== "/") } as const;
}
