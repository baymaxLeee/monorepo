import { isDeepStrictEqual } from "node:util";

import type { JSONSchema7 } from "@ai-sdk/provider";
import { canonicalDigest } from "@repo/runtime-core";
import type { AgentToolPlanning, AgentToolPolicy, ToolSourceProjection } from "@repo/runtime-core";

import { freezeDeclaration } from "./immutable.js";
import type {
  AgentPluginManifest,
  McpToolContribution,
  PersistedTurnPluginSnapshot,
  PluginActivation,
  ResolvedPluginActivation,
  ResolvedTurnPluginSnapshot,
} from "./types.js";
import { validateSelection, validateGrants } from "./validation.js";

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
    ...(activation.authorityDigest !== undefined && { authorityDigest: activation.authorityDigest }),
    ...(activation.endpoints && { endpoints: { ...activation.endpoints } }),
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

function project(plugins: readonly ResolvedPluginActivation[]) {
  const validated = validateSelection({ plugins });
  const projection = plugins.map(projectResolvedPlugin);
  return { validated, plugins: projection, snapshotDigest: "sha256:" + canonicalDigest(projection) };
}

function checked(snapshot: PersistedTurnPluginSnapshot) {
  const result = project(snapshot.plugins);
  if (snapshot.schemaVersion !== 1 || !snapshot.snapshotId || result.snapshotDigest !== snapshot.snapshotDigest)
    throw new Error("Invalid plugin snapshot identity or digest");
  return result;
}

export function normalizePersistedTurnPluginSnapshot(
  snapshot: PersistedTurnPluginSnapshot,
): PersistedTurnPluginSnapshot {
  const { plugins, snapshotDigest } = checked(snapshot);
  return freezeDeclaration({ schemaVersion: 1, snapshotId: snapshot.snapshotId, snapshotDigest, plugins });
}

export function validateResolvedSnapshot(snapshot: ResolvedTurnPluginSnapshot): void {
  validateGrants(snapshot, checked(snapshot).validated);
}

/** Execute from the checked projection, including on first load and App callbacks. */
export function resolveSnapshot(snapshot: ResolvedTurnPluginSnapshot): ResolvedTurnPluginSnapshot {
  const { plugins, snapshotDigest, validated } = checked(snapshot);
  validateGrants(snapshot, validated);
  return freezeDeclaration({
    schemaVersion: 1,
    snapshotId: snapshot.snapshotId,
    snapshotDigest,
    plugins,
    connectionGrants: structuredClone(snapshot.connectionGrants),
  });
}

export function createPluginSnapshot(
  packages: readonly ({ manifest: AgentPluginManifest } & Omit<PluginActivation, "pluginId">)[],
  connectionGrants: ResolvedTurnPluginSnapshot["connectionGrants"] = [],
): ResolvedTurnPluginSnapshot {
  const { plugins, snapshotDigest, validated } = project(
    packages.map(({ manifest, bindings, endpoints, authorityDigest }) => ({
      manifest,
      activation: { pluginId: manifest.id, bindings, endpoints, authorityDigest },
    })),
  );
  const snapshot = {
    schemaVersion: 1 as const,
    snapshotId: snapshotDigest,
    snapshotDigest,
    plugins,
    connectionGrants: structuredClone(connectionGrants),
  };
  validateGrants(snapshot, validated);
  return freezeDeclaration(snapshot);
}

export const toPersistedTurnPluginSnapshot = normalizePersistedTurnPluginSnapshot;

export async function resolveTurnPluginSnapshot(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: () => Promise<ResolvedTurnPluginSnapshot>,
): Promise<ResolvedTurnPluginSnapshot> {
  const canonical = frozen && normalizePersistedTurnPluginSnapshot(frozen);
  if (canonical?.plugins.length === 0) return freezeDeclaration({ ...canonical, connectionGrants: [] });
  const fresh = resolveSnapshot(await resolve());
  if (canonical && !isDeepStrictEqual(fresh.plugins, canonical.plugins)) {
    throw new Error("插件配置已变更，请开始新一轮会话以使用最新配置");
  }
  return fresh;
}
