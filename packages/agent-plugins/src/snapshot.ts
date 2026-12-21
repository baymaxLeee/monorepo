import { isDeepStrictEqual } from "node:util";

import type { JSONSchema7 } from "@ai-sdk/provider";
import { canonicalDigest } from "@repo/runtime-core";
import type { AgentToolPlanning, AgentToolPolicy, ToolSourceProjection } from "@repo/runtime-core";

import type {
  AgentPluginManifest,
  McpToolContribution,
  PersistedTurnPluginSnapshot,
  PluginActivation,
  ResolvedPluginActivation,
  ResolvedTurnPluginSnapshot,
} from "./types.js";
import { validateResolvedSnapshot } from "./validation.js";

function cloneSchema(schema: JSONSchema7): JSONSchema7 {
  return structuredClone(schema);
}

function projectSourceProjection(source: ToolSourceProjection): ToolSourceProjection {
  return source.kind === "document-results" ? { kind: source.kind, resolver: source.resolver } : { kind: source.kind };
}

function projectPolicy(policy: McpToolContribution["policy"]): McpToolContribution["policy"] {
  return {
    capability: policy.capability,
    effect: policy.effect,
    trust: policy.trust,
    execution: policy.execution,
    ...(policy.callableByCodeMode === undefined ? {} : { callableByCodeMode: policy.callableByCodeMode }),
    ...(policy.sourceProjection ? { sourceProjection: projectSourceProjection(policy.sourceProjection) } : {}),
    ...(policy.streaming === undefined ? {} : { streaming: policy.streaming }),
    ...(policy.uiKind === undefined ? {} : { uiKind: policy.uiKind }),
  } satisfies Omit<AgentToolPolicy, "source" | "pluginId">;
}

function projectPlanning(planning: AgentToolPlanning): AgentToolPlanning {
  return {
    summary: planning.summary,
    ...(planning.constraints ? { constraints: [...planning.constraints] } : {}),
    ...(planning.prerequisites ? { prerequisites: [...planning.prerequisites] } : {}),
    ...(planning.parallelizable === undefined ? {} : { parallelizable: planning.parallelizable }),
  };
}

function projectTool(tool: McpToolContribution): McpToolContribution {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: cloneSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: cloneSchema(tool.outputSchema) } : {}),
    policy: projectPolicy(tool.policy),
    planning: projectPlanning(tool.planning),
  };
}

function projectManifest(manifest: AgentPluginManifest): AgentPluginManifest {
  return {
    schemaVersion: 1,
    id: manifest.id,
    version: manifest.version,
    digest: manifest.digest,
    displayName: manifest.displayName,
    description: manifest.description,
    source: manifest.source,
    trust: manifest.trust,
    mcpServers: manifest.mcpServers.map((server) => ({
      name: server.name,
      url: server.url,
      ...(server.requiredBindings ? { requiredBindings: [...server.requiredBindings] } : {}),
      ...(server.optionalBindings ? { optionalBindings: [...server.optionalBindings] } : {}),
      tools: server.tools.map(projectTool),
    })),
  };
}

function projectActivation(activation: PluginActivation): PluginActivation {
  return {
    pluginId: activation.pluginId,
    ...(activation.bindings
      ? {
          bindings: Object.fromEntries(
            Object.entries(activation.bindings)
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, value]) => [key, value]),
          ),
        }
      : {}),
  };
}

function projectResolvedPlugin(resolved: ResolvedPluginActivation): ResolvedPluginActivation {
  return {
    manifest: projectManifest(resolved.manifest),
    activation: projectActivation(resolved.activation),
  };
}

/** Build an execution snapshot from host-selected packages. Secrets never affect its identity. */
export function createPluginSnapshot(
  packages: readonly { manifest: AgentPluginManifest; bindings?: PluginActivation["bindings"] }[],
  connectionGrants: ResolvedTurnPluginSnapshot["connectionGrants"] = [],
): ResolvedTurnPluginSnapshot {
  const plugins = packages.map(({ manifest, bindings }) => ({
    manifest,
    activation: { pluginId: manifest.id, ...(bindings && { bindings }) },
  }));
  const snapshotDigest = "sha256:" + canonicalDigest(plugins);
  const result: ResolvedTurnPluginSnapshot = {
    schemaVersion: 1,
    snapshotId: snapshotDigest,
    snapshotDigest,
    plugins,
    connectionGrants,
  };
  validateResolvedSnapshot(result);
  return result;
}

/** Canonicalize the persisted projection without retaining host-owned capability context. */
export function normalizePersistedTurnPluginSnapshot(
  snapshot: PersistedTurnPluginSnapshot,
): PersistedTurnPluginSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: snapshot.snapshotId,
    snapshotDigest: snapshot.snapshotDigest,
    plugins: snapshot.plugins.map(projectResolvedPlugin),
  };
}

/** Strip all ephemeral connection grants before a plugin snapshot crosses a persistence boundary. */
export function toPersistedTurnPluginSnapshot(snapshot: ResolvedTurnPluginSnapshot): PersistedTurnPluginSnapshot {
  return normalizePersistedTurnPluginSnapshot(snapshot);
}

/** Build every attempt's catalog from the same frozen fields, with freshly authorized grants. */
export async function resolveTurnPluginSnapshot(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: () => Promise<ResolvedTurnPluginSnapshot>,
): Promise<ResolvedTurnPluginSnapshot> {
  const canonical = frozen && normalizePersistedTurnPluginSnapshot(frozen);
  if (canonical?.plugins.length === 0) {
    return { ...canonical, connectionGrants: [] };
  }
  const fresh = await resolve();
  // Reject runtime-owned policy fields before the projection can discard them.
  validateResolvedSnapshot(fresh);
  const projected = toPersistedTurnPluginSnapshot(fresh);
  if (canonical && !isDeepStrictEqual(projected.plugins, canonical.plugins)) {
    throw new Error("插件配置已变更，请开始新一轮会话以使用最新配置");
  }
  return { ...(canonical ?? projected), snapshotId: fresh.snapshotId, connectionGrants: fresh.connectionGrants };
}
