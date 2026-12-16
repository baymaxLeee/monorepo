import { isAbsolute, posix } from "node:path";
import { domainToASCII } from "node:url";

export const BUILT_IN_PERMISSION_PROFILE_READ_ONLY = ":read-only" as const;
export const BUILT_IN_PERMISSION_PROFILE_WORKSPACE = ":workspace" as const;
export const BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS = ":danger-full-access" as const;

export type BuiltInPermissionProfileId =
  | typeof BUILT_IN_PERMISSION_PROFILE_READ_ONLY
  | typeof BUILT_IN_PERMISSION_PROFILE_WORKSPACE
  | typeof BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS;
export type PermissionProfileId = BuiltInPermissionProfileId | (string & {});

export const TEMP_DIRECTORY_PATH = ":tmpdir";
export const protectedMetadataNames = [".git", ".agents", ".aws"] as const;

export interface FileSystemPermissionEntry {
  path: string;
  access: "read" | "write" | "deny";
}

export interface NetworkEndpointAuthority {
  environmentId: string;
  host: string;
  port: number;
  protocol: "http" | "https";
}

export type NetworkSandboxPolicy = { type: "managed"; endpoints: NetworkEndpointAuthority[] } | { type: "public" };

export type PermissionProfile =
  | {
      type: "managed";
      fileSystem: { type: "restricted"; entries: FileSystemPermissionEntry[] } | { type: "unrestricted" };
      network: NetworkSandboxPolicy;
    }
  | { type: "disabled" }
  | { type: "external"; network: NetworkSandboxPolicy };

export interface AdditionalPermissionProfile {
  file_system?: { read?: string[]; write?: string[] };
  network?: { endpoints: NetworkEndpointAuthority[] };
}

export interface ActivePermissionProfile {
  id: PermissionProfileId;
  profile: PermissionProfile;
}

function normalizedAbsolutePath(path: string): string {
  if (!isAbsolute(path)) throw new Error(`permission path must be absolute: ${path}`);
  const normalized = posix.normalize(path);
  if (normalized.includes("\0")) throw new Error("permission path contains a null byte");
  return normalized;
}

export function canonicalNetworkEndpoint(endpoint: NetworkEndpointAuthority): NetworkEndpointAuthority {
  const environmentId = endpoint.environmentId.trim();
  if (!environmentId || environmentId.length > 128) throw new Error("network endpoint environment is invalid");
  const source = endpoint.host
    .trim()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  const host = domainToASCII(source).toLowerCase();
  if (!host || host.length > 253 || /[\s/?#@]/u.test(host)) throw new Error("network endpoint host is invalid");
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
    throw new Error("network endpoint port is invalid");
  }
  if (endpoint.protocol !== "http" && endpoint.protocol !== "https") {
    throw new Error("network endpoint protocol is invalid");
  }
  return { environmentId, host, port: endpoint.port, protocol: endpoint.protocol };
}

function cloneNetwork(policy: NetworkSandboxPolicy): NetworkSandboxPolicy {
  if (policy.type === "public") return { type: "public" };
  const byKey = new Map<string, NetworkEndpointAuthority>();
  for (const source of policy.endpoints) {
    const endpoint = canonicalNetworkEndpoint(source);
    byKey.set(`${endpoint.environmentId}\0${endpoint.protocol}\0${endpoint.host}\0${endpoint.port}`, endpoint);
  }
  return {
    type: "managed",
    endpoints: [...byKey.values()].sort((left, right) =>
      `${left.environmentId}\0${left.protocol}\0${left.host}\0${left.port}`.localeCompare(
        `${right.environmentId}\0${right.protocol}\0${right.host}\0${right.port}`,
      ),
    ),
  };
}

const FILE_SYSTEM_ACCESS_PRIORITY = { read: 0, write: 1, deny: 2 } as const;

export function cloneFileSystemEntries(
  entries: readonly FileSystemPermissionEntry[],
  temporaryDirectory?: string,
): FileSystemPermissionEntry[] {
  const byPath = new Map<string, FileSystemPermissionEntry>();
  for (const source of entries) {
    const path = source.path === TEMP_DIRECTORY_PATH ? (temporaryDirectory ?? TEMP_DIRECTORY_PATH) : source.path;
    const entry = { ...source, path: path === TEMP_DIRECTORY_PATH ? path : normalizedAbsolutePath(path) };
    const existing = byPath.get(entry.path);
    if (!existing || FILE_SYSTEM_ACCESS_PRIORITY[entry.access] > FILE_SYSTEM_ACCESS_PRIORITY[existing.access]) {
      byPath.set(entry.path, entry);
    }
  }
  return [...byPath.values()].sort((left, right) => {
    const depth = left.path.split("/").filter(Boolean).length - right.path.split("/").filter(Boolean).length;
    return depth || FILE_SYSTEM_ACCESS_PRIORITY[left.access] - FILE_SYSTEM_ACCESS_PRIORITY[right.access];
  });
}

export function clonePermissionProfile(profile: PermissionProfile): PermissionProfile {
  if (profile.type === "disabled") return { type: "disabled" };
  if (profile.type === "external") return { type: "external", network: cloneNetwork(profile.network) };
  return {
    type: "managed",
    fileSystem:
      profile.fileSystem.type === "unrestricted"
        ? { type: "unrestricted" }
        : { type: "restricted", entries: cloneFileSystemEntries(profile.fileSystem.entries) },
    network: cloneNetwork(profile.network),
  };
}

/** Intersect the frozen parent scope with the built-in read-only sandbox. */
export function reviewPermissionProfile(parent: PermissionProfile): PermissionProfile {
  if (parent.type !== "managed") throw new Error("Review requires a managed sandbox");
  if (parent.fileSystem.type === "unrestricted")
    return compilePermissionProfile(BUILT_IN_PERMISSION_PROFILE_READ_ONLY, { workspaceRoots: [] }).profile;
  const entries = parent.fileSystem.entries.map(
    ({ path, access }): FileSystemPermissionEntry => ({ path, access: access === "write" ? "read" : access }),
  );
  return {
    type: "managed",
    network: { type: "managed", endpoints: [] },
    fileSystem: { type: "restricted", entries: cloneFileSystemEntries(entries) },
  };
}

/** Widen writes for an approved command while retaining denials and network enforcement. */
export function permissionProfileForApprovedCommand(
  profile: PermissionProfile,
  immutableWriteRoots: readonly string[] = [],
): PermissionProfile {
  if (profile.type !== "managed" || profile.fileSystem.type !== "restricted") return clonePermissionProfile(profile);
  const denied = profile.fileSystem.entries.filter((entry) => entry.access === "deny");
  if (denied.some((entry) => entry.path === "/")) return clonePermissionProfile(profile);
  return clonePermissionProfile({
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "write" },
        ...denied,
        ...immutableWriteRoots.map((path) => ({ path, access: "read" as const })),
      ],
    },
    network: profile.network,
  });
}

export function compilePermissionProfile(
  id: PermissionProfileId,
  context: { workspaceRoots: readonly string[]; profiles?: Record<string, PermissionProfile> },
): ActivePermissionProfile {
  const workspaceRoots = [...new Set(context.workspaceRoots.map(normalizedAbsolutePath))];
  switch (id) {
    case BUILT_IN_PERMISSION_PROFILE_READ_ONLY:
      return {
        id,
        profile: {
          type: "managed",
          fileSystem: { type: "restricted", entries: [{ path: "/", access: "read" }] },
          network: { type: "managed", endpoints: [] },
        },
      };
    case BUILT_IN_PERMISSION_PROFILE_WORKSPACE:
      return {
        id,
        profile: {
          type: "managed",
          fileSystem: {
            type: "restricted",
            entries: [
              { path: "/", access: "read" },
              ...workspaceRoots.flatMap((root) => [
                { path: root, access: "write" as const },
                ...protectedMetadataNames.map((name) => ({ path: posix.join(root, name), access: "read" as const })),
              ]),
              { path: TEMP_DIRECTORY_PATH, access: "write" },
            ],
          },
          network: { type: "managed", endpoints: [] },
        },
      };
    case BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS:
      return {
        id,
        profile: { type: "disabled" },
      };
    default: {
      const profile = context.profiles?.[id];
      if (!profile) throw new Error(`unknown permission profile: ${id}`);
      return { id, profile: clonePermissionProfile(profile) };
    }
  }
}

export function permissionProfileHasDeniedReads(profile: PermissionProfile): boolean {
  return (
    profile.type === "managed" &&
    profile.fileSystem.type === "restricted" &&
    profile.fileSystem.entries.some((entry) => entry.access === "deny")
  );
}

function pathContains(parent: string, child: string): boolean {
  return parent === "/" || child === parent || child.startsWith(`${parent}/`);
}

function pathsOverlap(left: string, right: string): boolean {
  return pathContains(left, right) || pathContains(right, left);
}

export function validateAdditionalPermissions(
  base: PermissionProfile,
  additional: AdditionalPermissionProfile | undefined,
  options: { immutableWriteRoots?: readonly string[] } = {},
): void {
  if (!additional || base.type === "disabled") return;
  if (base.type === "external") {
    if (additional.file_system) throw new Error("additional filesystem permissions require managed enforcement");
    if (additional.network) throw new Error("additional network permissions require managed enforcement");
  }
  if (additional.network) {
    if (base.type !== "managed" || base.network.type !== "managed") {
      throw new Error("additional network endpoints require managed enforcement");
    }
    if (additional.network.endpoints.length === 0 || additional.network.endpoints.length > 64) {
      throw new Error("additional network authority must contain between 1 and 64 endpoints");
    }
    for (const endpoint of additional.network.endpoints) canonicalNetworkEndpoint(endpoint);
  }
  const deniedRoots =
    base.type === "managed" && base.fileSystem.type === "restricted"
      ? base.fileSystem.entries.filter((entry) => entry.access === "deny").map((entry) => entry.path)
      : [];
  const read = (additional.file_system?.read ?? []).map(normalizedAbsolutePath);
  const write = (additional.file_system?.write ?? []).map(normalizedAbsolutePath);
  for (const candidate of [...read, ...write]) {
    if (deniedRoots.some((root) => pathsOverlap(normalizedAbsolutePath(root), candidate))) {
      throw new Error(`additional permissions overlap a protected path: ${candidate}`);
    }
  }
  const immutableWriteRoots = (options.immutableWriteRoots ?? []).map(normalizedAbsolutePath);
  for (const candidate of write) {
    if (immutableWriteRoots.some((root) => pathsOverlap(root, candidate))) {
      throw new Error(`additional write permission overlaps an immutable path: ${candidate}`);
    }
  }
}

export function applyAdditionalPermissions(
  base: PermissionProfile,
  additional: AdditionalPermissionProfile | undefined,
): PermissionProfile {
  const result = clonePermissionProfile(base);
  if (!additional || result.type === "disabled") return result;

  const grants: FileSystemPermissionEntry[] = [
    ...(additional.file_system?.read ?? []).map((path) => ({ path, access: "read" as const })),
    ...(additional.file_system?.write ?? []).map((path) => ({ path, access: "write" as const })),
  ];
  if (grants.length) {
    if (result.type !== "managed") throw new Error("additional filesystem permissions require managed enforcement");
    if (result.fileSystem.type === "restricted") {
      const denied = result.fileSystem.entries.filter((entry) => entry.access === "deny");
      for (const candidate of grants) {
        const entry = { ...candidate, path: normalizedAbsolutePath(candidate.path) };
        if (denied.some((item) => pathContains(item.path, entry.path))) continue;
        const existing = result.fileSystem.entries.find((item) => item.path === entry.path);
        if (!existing) result.fileSystem.entries.push(entry);
        else if (existing.access !== "deny" && existing.access === "read" && entry.access === "write") {
          existing.access = "write";
        }
      }
    }
  }

  if (additional.network) {
    if (result.type !== "managed" || result.network.type !== "managed") {
      throw new Error("additional network endpoints require managed enforcement");
    }
    result.network = cloneNetwork({
      type: "managed",
      endpoints: [...result.network.endpoints, ...additional.network.endpoints],
    });
  }
  return clonePermissionProfile(result);
}

export function permissionProfileSummary(profile: PermissionProfile): "managed" | "disabled" | "external" {
  return profile.type;
}
