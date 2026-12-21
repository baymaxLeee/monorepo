import { createHash } from "node:crypto";

import { z } from "zod";

import type { AgentPluginManifest, PluginSkillContribution, McpToolContribution } from "./types.js";

const name = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/u)
  .max(64)
  .refine((value) => !value.includes("__"));
const binary = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u);
const version = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
  );
const text = z.string().refine((value) => !!value.trim());

/** Distribution metadata, never a command line. A host chooses how to provision its pinned executables. */
const cli = z
  .strictObject({
    registryType: z.literal("npm"),
    identifier: z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u),
    version,
    bin: binary,
    /** A server dependency alone never grants direct command access. */
    tool: z.strictObject({ name, description: text }).readonly().optional(),
  })
  .readonly();
const stdio = z
  .strictObject({
    name,
    transport: z.literal("stdio"),
    command: binary,
    args: z.array(z.string().regex(/^[^\0]*$/u)).readonly(),
  })
  .readonly();
const schema = z.custom<McpToolContribution["inputSchema"]>(
  (value) => !!value && typeof value === "object" && !Array.isArray(value),
);
const mcpTool = z.strictObject({
  name: text,
  description: text,
  inputSchema: schema,
  outputSchema: schema.optional(),
  policy: z.strictObject({
    capability: z.enum(["search", "files", "planning", "interaction", "delegation", "media", "memory", "external"]),
    effect: z.enum(["read", "write", "add", "update", "destructive", "none", "unknown"]),
    trust: z.enum(["closed", "private-untrusted", "open-world", "unknown"]),
    execution: z.literal("inline"),
    callableByCodeMode: z.boolean().optional(),
    sourceProjection: z
      .union([
        z.strictObject({ kind: z.enum(["fetched-page", "url-results"]) }),
        z.strictObject({ kind: z.literal("document-results"), resolver: text }),
      ])
      .optional(),
  }),
  planning: z.strictObject({
    summary: text,
    parallelizable: z.boolean().optional(),
    constraints: z.array(text).optional(),
    prerequisites: z.array(text).optional(),
  }),
}) satisfies z.ZodType<McpToolContribution>;
const http = z
  .strictObject({
    name,
    transport: z.literal("streamable-http"),
    url: z.url({ protocol: /^https?$/ }),
    tools: z.array(mcpTool).min(1).readonly(),
    requiredBindings: z.array(name).readonly().optional(),
    optionalBindings: z.array(name).readonly().optional(),
  })
  .readonly();
const skill = z.strictObject({
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  description: text,
  body: text,
});

/** Trusted, JSON-serializable input to the build. Hosts own credentials, deployment routing and executable bindings. */
const bundledPluginSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    namespace: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
    version,
    displayName: text,
    description: text,
    clis: z.array(cli).readonly().optional(),
    mcpServers: z
      .array(z.union([stdio, http]))
      .readonly()
      .optional(),
    skills: z.array(skill).readonly().optional(),
  })
  .superRefine(({ clis = [], mcpServers = [], skills = [] }, ctx) => {
    const bins = new Set(clis.map((item) => item.bin));
    if (
      bins.size !== clis.length ||
      new Set(mcpServers.map((item) => item.name)).size !== mcpServers.length ||
      new Set(skills.map((item) => item.name)).size !== skills.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate CLI, MCP server or skill in plugin package" });
  });

export type BundledPlugin = z.input<typeof bundledPluginSchema>;

/** One public inventory for hosted and packaged plugins. Credentials, launch paths and Skill bodies stay private. */
export interface PluginPackage {
  readonly id: string;
  readonly version: string;
  readonly displayName: string;
  readonly description: string;
  readonly clis: readonly z.infer<typeof cli>[];
  readonly mcpServers: readonly (z.infer<typeof stdio> | { name: string; transport: "streamable-http" })[];
  readonly skills: readonly PluginSkillContribution[];
}

export function hostedPackage(manifest: AgentPluginManifest): PluginPackage {
  const { id, version, displayName, description } = manifest;
  return {
    id,
    version,
    displayName,
    description,
    clis: [],
    mcpServers: manifest.mcpServers.map(({ name }) => ({ name, transport: "streamable-http" })),
    skills: [],
  };
}

export function compilePackage(input: BundledPlugin) {
  const {
    namespace,
    displayName,
    description,
    version,
    clis = [],
    mcpServers = [],
    skills = [],
  } = bundledPluginSchema.parse(input);
  const id = namespace + "@builtin";
  const httpServers = mcpServers
    .filter((server) => server.transport === "streamable-http")
    .map(({ transport: _, ...server }) => server);
  const stdioServers = mcpServers.filter((server) => server.transport === "stdio");
  const bodies = new Map<string, string>();
  const inventory = Object.freeze({
    id,
    displayName,
    description,
    version,
    clis: Object.freeze(clis),
    mcpServers: Object.freeze(
      mcpServers.map((server) =>
        server.transport === "stdio" ? server : { name: server.name, transport: server.transport },
      ),
    ),
    skills: Object.freeze(
      skills.map(({ name, description, body }) => {
        const sha256 = createHash("sha256").update(body).digest("hex");
        bodies.set(name, body);
        return Object.freeze({ name, description, id: name, sha256 });
      }),
    ),
  } satisfies PluginPackage);
  return { namespace, inventory, stdioServers, httpServers, loadBody: (name: string) => bodies.get(name) };
}
