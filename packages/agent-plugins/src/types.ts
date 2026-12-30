import type { JSONSchema7 } from "@ai-sdk/provider";
import type {
  SkillSource,
  SkillSourceEntry,
  SkillListing,
  SessionView,
  AgentToolManifest,
  AgentToolPlanning,
  AgentToolPolicy,
} from "@repo/runtime-core";

import type { MountedExtension } from "./extension.js";
import type { PluginPackage } from "./package.js";

/** Non-secret host authorization. Credentials and tool policy never enter this shape. */
export interface PluginActivation {
  /** Stable `name@marketplace` identity selected by the product host. */
  pluginId: string;
  /** Manifest-declared, non-secret resource bindings such as project or canvas IDs. */
  bindings?: Readonly<Record<string, string>>;
  /** Actual HTTP routes for logical package endpoints, supplied only by the trusted host. */
  endpoints?: Readonly<Record<string, string>>;
}

export type PluginSourceKind = "external-mcp" | "bundled";
export type PluginTrustLevel = "system" | "verified" | "unverified";

export interface AgentPluginContext {
  readonly skillSource?: SkillSource | null;
  readonly extensions?: readonly MountedExtension[];
  signal?: AbortSignal;
}

export interface PluginSkillContribution {
  id: string;
  name: string;
  description: string;
  sha256: string;
  resources: readonly { path: string; sha256: string }[];
}

export interface McpToolContribution {
  /** Tool name as advertised and invoked on the MCP server. */
  name: string;
  description: string;
  /** Immutable schema reviewed when the plugin release was published. */
  inputSchema: JSONSchema7;
  outputSchema?: JSONSchema7;
  policy: Omit<AgentToolPolicy, "source" | "pluginId" | "pluginApprovalKey" | "codeModeCaller">;
  planning: AgentToolPlanning;
}

export interface McpServerContribution {
  /** Stable server namespace across plugin releases. */
  name: string;
  /** Fixed HTTP endpoint owned by the release. */
  url: string;
  /** Permit discovery and authenticated text reads from the MCP Skills extension. */
  skills?: true;
  requiredBindings?: readonly string[];
  optionalBindings?: readonly string[];
  tools: readonly McpToolContribution[];
}

/** Immutable, digest-addressed release manifest verified by the execution host. */
export interface AgentPluginManifest {
  schemaVersion: 1;
  id: string;
  version: string;
  digest: string;
  displayName: string;
  description: string;
  source: PluginSourceKind;
  trust: PluginTrustLevel;
  mcpServers: readonly McpServerContribution[];
}

/** Secret-bearing connection material is deliberately outside the persisted manifest digest. */
export interface McpConnectionGrant {
  pluginId: string;
  serverName: string;
  headers: Readonly<Record<string, string>>;
  expiresAt?: string;
}

export interface ResolvedPluginActivation {
  manifest: AgentPluginManifest;
  activation: PluginActivation;
}

/**
 * Trusted, Turn-frozen resolution result. Runtime persists the manifest/activation projection and
 * keeps connection grants in memory only. Every host obtains this shape through a trusted resolver;
 * renderers do not supply activations or receive grants.
 */
export interface ResolvedTurnPluginSnapshot {
  schemaVersion: 1;
  snapshotId: string;
  snapshotDigest: string;
  plugins: readonly ResolvedPluginActivation[];
  connectionGrants: readonly McpConnectionGrant[];
}

/**
 * Durable audit/recovery projection of a Turn-frozen plugin resolution.
 *
 * This shape is intentionally declared field-by-field instead of deriving from
 * `ResolvedTurnPluginSnapshot`: adding new connection material to the resolved
 * shape must never make it persist by default.
 */
export interface PersistedTurnPluginSnapshot {
  schemaVersion: 1;
  snapshotId: string;
  snapshotDigest: string;
  plugins: readonly ResolvedPluginActivation[];
}

export type PluginRuntimeStatus = "connecting" | "connected" | "failed" | "closed";

export type PluginRuntimeEvent =
  | {
      type: "mcp-connection";
      pluginId: string;
      serverName: string;
      status: PluginRuntimeStatus;
      error?: string;
    }
  | {
      type: "mcp-inventory";
      pluginId: string;
      serverName: string;
      tools: readonly string[];
    };

export interface PluginRuntimeOptions {
  observe?: (event: PluginRuntimeEvent) => void | Promise<void>;
  onUncaughtError?: (error: unknown) => void;
}

export interface LoadedPluginContribution {
  manifests: AgentToolManifest[];
  dispose?: () => void | Promise<void>;
}

export interface ResolvedPluginSet {
  project(
    view: SessionView,
    before: number,
  ): {
    key: string;
    manifests: AgentToolManifest[];
    skills: SkillListing[];
    unavailable: readonly string[];
    programInstructions: readonly string[];
    shellClis: readonly string[];
  };
  instructions?: readonly string[];
  snapshotId: string;
  snapshotDigest: string;
  manifests: AgentToolManifest[];
  shellClis: readonly string[];
  packages: readonly PluginPackage[];
  skills: SkillListing[];
  selectedSkill?: SkillSourceEntry;
  dispose(): Promise<void>;
}
