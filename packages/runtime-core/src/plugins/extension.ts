import { createHash } from "node:crypto";

import type { JSONSchema7 } from "@ai-sdk/provider";
import { jsonSchema, type ToolResultOutput } from "@ai-sdk/provider-utils";
import { dynamicTool, type ToolSet } from "ai";

import { canonicalDigest } from "../protocol/canonical.js";
import { publishedWorkspaceFileSchema } from "../protocol/generated/chat-ui.js";
import { defineAgentTool } from "../tools/core/manifest.js";
import type { AgentToolManifest, RuntimeToolExecutionOptions, ToolEffect } from "../tools/core/types.js";
import type { AgentPluginManifest, ResolvedTurnPluginSnapshot } from "./types.js";
import { validateResolvedSnapshot } from "./validation.js";

const publishedFiles = publishedWorkspaceFileSchema.strict().array().min(1);

/** Only the host can bind executable code. The journal stores the content-addressed release. */
export interface ExtensionTool<Context> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema7;
  readonly effect: ToolEffect;
  readonly deferred?: boolean;
  readonly approval?: "once";
  readonly uiKind?: "artifact";
  execute(
    input: Record<string, unknown>,
    context: Context,
    signal: AbortSignal,
    options: Pick<RuntimeToolExecutionOptions, "toolCallId" | "reportProgress">,
  ): Promise<unknown>;
  toModelOutput?(output: unknown): ToolResultOutput;
}

export interface MountedExtension {
  readonly manifest: AgentPluginManifest;
  readonly instructions: string;
  readonly bodies: ReadonlyMap<string, string>;
  bind(resources: AsyncDisposableStack, signal: AbortSignal): AgentToolManifest[];
}

export function defineExtension<Port, Context>(definition: {
  activate(port: Port, resources: AsyncDisposableStack, signal: AbortSignal): Context;
  namespace: string;
  version: string;
  displayName: string;
  description: string;
  instructions: string;
  skills?: readonly { name: string; description: string; body: string }[];
  tools: readonly ExtensionTool<Context>[];
}) {
  const { namespace, version, displayName, description, instructions, tools } = definition;
  if (!/^[a-z][a-z0-9_]*$/.test(namespace) || namespace.includes("__")) throw new Error("Invalid extension namespace");
  const id = namespace + "@builtin";
  const bodies = new Map<string, string>();
  const skills = definition.skills?.map(({ name, description, body }) => {
    const sha256 = createHash("sha256").update(body).digest("hex");
    bodies.set(name, body);
    return { name, description, id: name, assetId: id + ":" + name, sha256, revisionId: sha256 };
  });
  const declarations = tools.map(({ name, description, inputSchema, effect, deferred, approval, uiKind }) => {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || name.includes("__") || !description.trim())
      throw new Error("Invalid extension tool");
    return {
      name,
      description,
      inputSchema,
      effect,
      deferred: !!deferred,
      ...(approval && { approval }),
      ...(uiKind && { uiKind }),
    };
  });
  if (new Set(declarations.map((tool) => tool.name)).size !== tools.length) throw new Error("Duplicate extension tool");
  const release = {
    schemaVersion: 1,
    id,
    version,
    displayName,
    description,
    source: "bundled",
    trust: "system",
    mcpServers: [],
    ...(skills ? { skills } : {}),
  } as const;
  const digest = "sha256:" + canonicalDigest({ release, instructions, tools: declarations });
  const manifest: AgentPluginManifest = { ...release, digest };
  return {
    manifest,
    mount(port: Port): MountedExtension {
      return {
        manifest,
        instructions,
        bodies,
        bind(resources, signal) {
          const ctx = definition.activate(port, resources, signal);
          return tools.map((tool) => {
            const name = namespace + "__" + tool.name;
            return defineAgentTool(
              name,
              dynamicTool({
                description: tool.description,
                inputSchema: jsonSchema(tool.inputSchema),
                async execute(input, options: RuntimeToolExecutionOptions) {
                  const callSignal = options.abortSignal ? AbortSignal.any([signal, options.abortSignal]) : signal;
                  callSignal.throwIfAborted();
                  let active = true;
                  try {
                    const result = await tool.execute(input as Record<string, unknown>, ctx, callSignal, {
                      toolCallId: options.toolCallId,
                      reportProgress(progress) {
                        if (active && !callSignal.aborted) options.reportProgress?.(progress);
                      },
                    });
                    // Fail at the extension boundary before a malformed receipt can
                    // promise a file that the persistent projection would discard.
                    if (
                      tool.uiKind === "artifact" &&
                      (!result ||
                        typeof result !== "object" ||
                        !("files" in result) ||
                        !publishedFiles.safeParse(result.files).success)
                    )
                      throw new Error("The extension did not publish a valid workspace file.");
                    return result;
                  } finally {
                    active = false;
                  }
                },
                ...(tool.toModelOutput
                  ? { toModelOutput: ({ output }: { output: unknown }) => tool.toModelOutput!(output) }
                  : {}),
              }) as ToolSet[string],
              {
                source: "extension",
                pluginId: id,
                capability: "external",
                trust: "open-world",
                execution: "inline",
                effect: tool.effect,
                uiKind: tool.uiKind,
                pluginApprovalKey: { digest: canonicalDigest({ id, digest, name }), session: tool.approval !== "once" },
              },
              { summary: tool.description },
              { exposure: tool.deferred ? "deferred" : "direct" },
            );
          });
        },
      };
    },
  };
}

/** Attach only compiled-in releases, before snapshotting. Remote callers cannot request native code. */
export function withExtensions(
  snapshot: ResolvedTurnPluginSnapshot,
  extensions: readonly { manifest: AgentPluginManifest }[],
): ResolvedTurnPluginSnapshot {
  if (snapshot.plugins.some((p) => p.manifest.source === "bundled"))
    throw new Error("Remote snapshot contains a bundled extension");
  const plugins = [
    ...snapshot.plugins,
    ...extensions.map(({ manifest }) => ({ manifest, activation: { pluginId: manifest.id } })),
  ];
  const result = {
    ...snapshot,
    plugins,
    snapshotDigest:
      "sha256:" + canonicalDigest([snapshot.snapshotDigest, extensions.map(({ manifest }) => manifest.digest)]),
  };
  validateResolvedSnapshot(result);
  return result;
}
