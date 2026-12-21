import { isDeepStrictEqual } from "node:util";

import type { JSONSchema7 } from "@ai-sdk/provider";
import { jsonSchema, type ToolResultOutput } from "@ai-sdk/provider-utils";
import {
  canonicalDigest,
  publishedWorkspaceFileSchema,
  defineAgentTool,
  type AgentToolManifest,
  type RuntimeToolExecutionOptions,
  type ToolEffect,
  type CodeModeScope,
} from "@repo/runtime-core";
import { dynamicTool, tool as sdkTool, type ToolSet } from "ai";
import { z } from "zod";

import { freezeDeclaration } from "./immutable.js";
import { compilePackage, type BundledPlugin, type PluginPackage } from "./package.js";
import { compileProgram, type ProgramContribution } from "./program.js";
import type { AgentPluginManifest, PluginActivation } from "./types.js";

const publishedFiles = publishedWorkspaceFileSchema.strict().array().min(1);

/** Only the host can bind executable code. The journal stores the content-addressed release. */
export interface ExtensionTool<Context> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema7;
  readonly effect: ToolEffect;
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
  readonly executionDigest: string;
  readonly toolNames: readonly string[];

  readonly inventory: PluginPackage;
  loadBody(name: string): string | undefined;
  loadFile(name: string, path: string): string | undefined;
  bind(
    resources: AsyncDisposableStack,
    signal: AbortSignal,
    activation?: PluginActivation,
  ): { manifests: AgentToolManifest[]; program?: CodeModeScope };
}

/** A trusted host resolves a fixed binary and owns isolation. No shell, cwd or environment is accepted from the model. */
export interface CliBinding {
  readonly identifier: string;
  readonly bin: string;
  readonly version: string;
  run(args: readonly string[], signal: AbortSignal): Promise<string>;
}

function bindCommands(inventory: PluginPackage, bindings: readonly CliBinding[]) {
  const commands = inventory.clis.filter((cli) => cli.tool !== undefined);
  if (commands.length !== bindings.length) throw new Error("Missing or unexpected CLI binding: " + inventory.id);
  return commands.map(({ tool, bin, version, identifier }) => {
    const binding = bindings.find(
      (item) => item.identifier === identifier && item.bin === bin && item.version === version,
    );
    if (!binding || !tool) throw new Error("CLI version or binding mismatch: " + bin);
    return { tool, binding };
  });
}

function commandTools(
  namespace: string,
  inventory: PluginPackage,
  executionDigest: string,
  activation: PluginActivation,
  commands: ReturnType<typeof bindCommands>,
  signal: AbortSignal,
) {
  return commands.map(({ tool, binding }) => {
    const name = namespace + "__" + tool.name;
    const inputSchema = z.strictObject({ args: z.array(z.string().regex(/^[^\0]*$/u)) });
    return defineAgentTool(
      name,
      sdkTool({
        description: tool.description,
        inputSchema,
        execute(input, { abortSignal }) {
          const active = abortSignal ? AbortSignal.any([signal, abortSignal]) : signal;
          active.throwIfAborted();
          return binding.run(inputSchema.parse(input).args, active);
        },
      }),
      {
        source: "extension",
        pluginId: inventory.id,
        capability: "external",
        trust: "open-world",
        execution: "inline",
        effect: "unknown",
        pluginApprovalKey: { digest: canonicalDigest({ activation, executionDigest, name }), session: false },
      },
      { summary: tool.description },
      { exposure: "deferred" },
    );
  });
}

/** Host code is bound separately. A skills-only package needs no execution adapter. */
export function definePlugin<Port = void, Context = void>(
  input: BundledPlugin,
  adapter?: {
    activate(port: Port, resources: AsyncDisposableStack, signal: AbortSignal): Context;
    servers?: readonly {
      readonly name: string;
      readonly command: string;
      readonly version: string;
      readonly args: readonly string[];
    }[];
    instructions?: string;
    program?: ProgramContribution<Context>;
    tools: readonly ExtensionTool<Context>[];
  },
) {
  const { namespace, inventory, stdioServers, httpServers, loadBody, loadFile } = compilePackage(input);
  const { id, version, displayName, description, clis, mcpServers } = inventory;
  const servers = adapter?.servers ?? [];
  if (
    stdioServers.length !== servers.length ||
    stdioServers.some((declaration) => {
      const server = servers.find((item) => item.name === declaration.name);
      const cli = clis.find((item) => item.bin === declaration.command);
      return (
        !server ||
        server.command !== declaration.command ||
        (cli && cli.version !== server.version) ||
        !isDeepStrictEqual(server.args, declaration.args)
      );
    })
  )
    throw new Error("MCP adapter and plugin package disagree: " + id);
  const instructions = adapter?.instructions ?? "";
  const activate = adapter?.activate;
  const tools = (adapter?.tools ?? []).map((tool) => ({
    ...tool,
    inputSchema: freezeDeclaration(structuredClone(tool.inputSchema)),
  }));
  const program = adapter?.program && compileProgram(adapter.program, tools);
  const commands = clis.flatMap((cli) => (cli.tool ? [cli.tool.name] : []));
  if (!tools.length && (stdioServers.length || (!inventory.skills.length && !clis.length && !httpServers.length)))
    throw new Error("Missing plugin contributions");
  const declarations = tools.map(({ name, description, inputSchema, effect, approval, uiKind }) => {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || name.includes("__") || !description.trim())
      throw new Error("Invalid extension tool");
    return {
      name,
      description,
      inputSchema,
      effect,
      ...(approval && { approval }),
      ...(uiKind && { uiKind }),
    };
  });
  if (new Set([...commands, ...declarations.map((tool) => tool.name)]).size !== tools.length + commands.length)
    throw new Error("Duplicate extension tool");
  const release = {
    schemaVersion: 1,
    id,
    version,
    displayName,
    description,
    source: "bundled",
    trust: "system",
    mcpServers: Object.freeze(httpServers),
  } as const;
  // Recovery pins the whole package, whereas approvals bind only executable capabilities.
  const executionDigest = canonicalDigest({
    id,
    version,
    clis,
    mcpServers,
    httpServers,
    servers,
    tools: declarations,
    ...(program && { program: program.declaration }),
  });
  const digest =
    "sha256:" +
    canonicalDigest({
      release,
      executionDigest,
      instructions,
      skills: inventory.skills,
      ...(program && { guide: program.guide }),
    });
  const manifest: AgentPluginManifest = freezeDeclaration({ ...release, digest });
  return {
    manifest,
    inventory,
    server(name: string) {
      const declaration = stdioServers.find((server) => server.name === name);
      if (!declaration) throw new Error("Undeclared MCP server: " + name);
      return declaration;
    },
    mount(
      provide: (() => Port) | (Port extends void ? void : never),
      bindings: readonly CliBinding[] = [],
    ): MountedExtension {
      const bound = bindCommands(inventory, bindings);
      return {
        toolNames: [...commands, ...declarations.map((tool) => tool.name)].map((name) => namespace + "__" + name),
        manifest,
        instructions,
        executionDigest,
        inventory,
        loadBody,
        loadFile,
        bind(resources, signal, activation = { pluginId: id }) {
          const cliTools = commandTools(namespace, inventory, executionDigest, activation, bound, signal);
          if (!activate) return { manifests: cliTools };
          let runtime: { value: Context } | undefined;
          function context() {
            signal.throwIfAborted();
            runtime ??= { value: activate!(provide?.() as Port, resources, signal) };
            return runtime.value;
          }
          const manifests = [
            ...cliTools,
            ...tools.map((tool) => {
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
                      const result = await tool.execute(input as Record<string, unknown>, context(), callSignal, {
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
                  pluginApprovalKey: {
                    digest: canonicalDigest({ activation, executionDigest, name }),
                    session: tool.approval !== "once",
                  },
                },
                { summary: tool.description },
                { exposure: "deferred" },
              );
            }),
          ];
          return {
            manifests,
            program: program?.bind({ context, manifests, namespace }, signal, activation, executionDigest),
          };
        },
      };
    },
  };
}
