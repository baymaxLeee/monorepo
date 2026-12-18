import { createHash } from "node:crypto";

import mcpPackage from "@playwright/mcp/package.json";
import {
  resolveTurnPluginSnapshot,
  type AgentPluginManifest,
  type PersistedTurnPluginSnapshot,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  type SkillSourceEntry,
} from "@repo/runtime-core";
import { parse } from "yaml";
import { z } from "zod";

import playwright from "../../../../plugins/playwright/plugin.json";
import inspectSkill from "../../../../plugins/playwright/skills/i18n-inspect/SKILL.md?raw";
import tools from "../../../../plugins/playwright/tools.generated.json";
import { browserReads } from "./playwright";

const digest = (data: string) => createHash("sha256").update(data).digest("hex");

// The worker owns this release. Neither the workspace nor a client can supply an endpoint or tool policy.
function bundledPlaywright() {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(inspectSkill);
  if (!header) throw new Error("Playwright SKILL.md 缺少 frontmatter");
  const { name, description } = z
    .object({ name: z.string().min(1), description: z.string().min(1) })
    .parse(parse(header[1]));
  const sha256 = digest(inspectSkill);
  const id = `${playwright.name}@local`;
  const assetId = `${id}:${name}`;
  const skill: SkillSourceEntry = {
    id: assetId,
    name: assetId,
    description,
    loadBody: async () => inspectSkill.slice(header[0].length),
  };
  const release: Omit<AgentPluginManifest, "digest"> = {
    schemaVersion: 1,
    id,
    version: playwright.version + "+mcp." + mcpPackage.version,
    displayName: playwright.extensions["com.openai"].interface.displayName,
    description: playwright.description,
    source: "local",
    trust: "unverified",
    mcpServers: [
      {
        name: playwright.name,
        url: "stdio:" + playwright.name,
        tools: (tools as unknown as AgentPluginManifest["mcpServers"][number]["tools"]).map((tool) =>
          browserReads.has(tool.name)
            ? {
                ...tool,
                policy: { ...tool.policy, effect: "read" },
                planning: {
                  ...tool.planning,
                  prerequisites: ["First list tabs or navigate in this turn. Omit filename."],
                },
              }
            : tool,
        ),
      },
    ],
    skills: [{ name, description, id: name, assetId, revisionId: digest(JSON.stringify([sha256])), sha256 }],
  };
  const manifest = { ...release, digest: "sha256:" + digest(JSON.stringify(release)) };
  return { manifest, skill };
}

const { manifest, skill } = bundledPlaywright();

// Verify the entire upstream inventory at handshake. Only register browser actions
// with the agent: running Node code in the MCP process would bypass the local supervisor.
export function localPluginTools({ manifests }: ResolvedPluginSet) {
  return manifests.filter((tool) => tool.name !== "mcp__playwright__browser_run_code_unsafe");
}

export async function defaultLocalPlugins(signal: AbortSignal): Promise<ResolvedTurnPluginSnapshot> {
  signal.throwIfAborted();
  return {
    schemaVersion: 1,
    snapshotId: manifest.digest,
    snapshotDigest: manifest.digest,
    plugins: [{ manifest, activation: { pluginId: manifest.id } }],
    connectionGrants: manifest.mcpServers.map(({ name }) => ({ pluginId: manifest.id, serverName: name, headers: {} })),
  };
}

export async function resolveLocalPlugins(
  frozen: PersistedTurnPluginSnapshot | null,
  resolve: typeof defaultLocalPlugins,
  signal: AbortSignal,
) {
  const snapshot = await resolveTurnPluginSnapshot(frozen, [], () => resolve(signal));
  const bodies = new Map<string, SkillSourceEntry>();
  if (snapshot.plugins.some((p) => p.manifest.id === manifest.id && p.manifest.digest === manifest.digest))
    bodies.set(skill.name, skill);
  return { snapshot, bodies };
}
