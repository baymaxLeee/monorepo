import {
  cloneFileSystemEntries,
  TEMP_DIRECTORY_PATH,
  clonePermissionProfile,
  type NetworkSandboxPolicy,
  type PermissionProfile,
} from "../execution/policy/permissions.js";

type PlatformSandbox = "macos-seatbelt" | "linux-seccomp";
type SandboxablePreference = "auto" | "require" | "forbid";
export type SandboxOperation = "command" | "file-system-helper";
export type SandboxFileSystem = Extract<PermissionProfile, { type: "managed" }>["fileSystem"];

type PreparedLaunchPolicy<B extends PlatformSandbox> =
  | { type: "none" }
  | { type: B; fileSystem: SandboxFileSystem; network: NetworkSandboxPolicy | null };

function shouldSandbox(profile: PermissionProfile, preference: SandboxablePreference, managedNetwork: boolean) {
  if (preference !== "auto") return preference === "require";
  if (managedNetwork) return true;
  if (profile.type !== "managed") return false;
  if (profile.network.type === "managed") return true;
  if (profile.fileSystem.type === "unrestricted") return false;
  const entries = profile.fileSystem.entries;
  return (
    !entries.some((entry) => entry.path === "/" && entry.access === "write") ||
    entries.some((entry) => entry.access !== "write")
  );
}

export class SandboxManager<B extends PlatformSandbox> {
  constructor(
    private readonly platform: B | "none",
    private readonly temporaryDirectory: string,
  ) {
    if (!temporaryDirectory.startsWith("/") || temporaryDirectory.includes("\0"))
      throw new Error("Expected an absolute executor temporary directory");
  }

  selectInitial(profile: PermissionProfile, preference: SandboxablePreference, managedNetwork: boolean): B | "none" {
    return shouldSandbox(profile, preference, managedNetwork) ? this.platform : "none";
  }

  transform<E extends Record<string, string | undefined>>(
    profile: PermissionProfile,
    request: {
      operation: SandboxOperation;
      enforceManagedNetwork?: boolean;
      command: readonly string[];
      cwd: string;
      env: E;
    },
  ) {
    if (!request.command[0] || request.command.some((arg) => arg.includes("\0")))
      throw new Error("Invalid sandbox command argv");
    if (!request.cwd.startsWith("/") || request.cwd.includes("\0"))
      throw new Error("Expected an absolute executor working directory");
    return {
      command: [...request.command],
      cwd: request.cwd,
      env: { ...request.env },
      sandbox: this.prepareLaunchPolicy(profile, request.operation, request.enforceManagedNetwork),
    };
  }

  private prepareLaunchPolicy(
    profile: PermissionProfile,
    operation: SandboxOperation,
    enforceManagedNetwork?: boolean,
  ): PreparedLaunchPolicy<B> {
    if (profile.type === "external") throw new Error("No external sandbox owner is installed on this executor");
    const helper = operation === "file-system-helper";
    const managedNetwork = enforceManagedNetwork ?? (!helper && profile.type === "managed");
    if (helper && managedNetwork) throw new Error("Filesystem helpers cannot use managed networking");
    const permissions = clonePermissionProfile(profile);
    if (
      permissions.type === "managed" &&
      permissions.fileSystem.type === "restricted" &&
      permissions.fileSystem.entries.some((entry) => entry.path === TEMP_DIRECTORY_PATH)
    ) {
      permissions.fileSystem.entries = cloneFileSystemEntries(permissions.fileSystem.entries, this.temporaryDirectory);
    }
    const preference = helper ? "require" : "auto";
    const backend = this.selectInitial(permissions, preference, managedNetwork);
    if (backend === "none") {
      if (shouldSandbox(permissions, preference, managedNetwork)) throw new Error("Platform sandbox unavailable");
      return { type: "none" };
    }
    // Each managed command in either product host uses its own broker. A
    // filesystem helper has a restricted network namespace and no proxy or review callback.
    return {
      type: backend,
      fileSystem: permissions.type === "managed" ? permissions.fileSystem : { type: "unrestricted" },
      network: managedNetwork ? (permissions.type === "managed" ? permissions.network : { type: "public" }) : null,
    };
  }
}
