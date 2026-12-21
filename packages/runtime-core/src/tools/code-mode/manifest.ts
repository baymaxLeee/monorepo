import { experimental_codeModeTool as codeModeTool } from "@ai-sdk/code-mode";
import type { JSONValue, JSONSchema7 } from "@ai-sdk/provider";
import { jsonSchema, type ToolSet } from "ai";
import { z } from "zod";

import { defineAgentTool, transformToolPreservingCaller } from "../core/manifest.js";
import type { RuntimeToolExecutionOptions } from "../core/types.js";
import { type CodeModeScope, runScopedProgram } from "./program.js";

const CODE_MODE_WALL_CLOCK_LIMIT_MS = 2_147_483_647;

const CODE_MODE_GUIDANCE = [
  "Use Code Mode for two or more independent read-only tool calls, or when intermediate results need programmatic deduplication, filtering, joining, or reduction before reaching the model.",
  "For a single result, call the relevant tool directly.",
  "The isolated QuickJS runtime supports ordinary ECMAScript, Promise, JSON, and regular expressions, but URL, fetch, process, require, module, Buffer, filesystem, WebCrypto, eval, and dynamic Function are not available.",
  "Use only tools from the latest capability catalog for network access, await every tool call, use Promise.all for independent calls, and return compact JSON-serializable results instead of complete source documents.",
].join(" ");

const UNAVAILABLE_GLOBALS = new Set([
  "Buffer",
  "Function",
  "URL",
  "crypto",
  "eval",
  "fetch",
  "module",
  "performance",
  "process",
  "require",
]);

class CodeModeGuidanceError extends Error {
  readonly retryable = false;
  readonly source = "code-mode";

  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CodeModeGuidanceError";
  }
}

export function codeModeFailure(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const code = "code" in error && typeof error.code === "string" ? error.code : "CODE_MODE_ERROR";
  const details =
    "details" in error && error.details && typeof error.details === "object"
      ? (error.details as Record<string, unknown>)
      : undefined;
  const missingGlobal = /\b([A-Za-z_$][\w$]*) is not defined\b/u.exec(error.message)?.[1];
  if (missingGlobal && UNAVAILABLE_GLOBALS.has(missingGlobal)) {
    return new CodeModeGuidanceError(
      "CODE_MODE_UNAVAILABLE_GLOBAL",
      `${missingGlobal} is not available in the QuickJS runtime. Use ordinary string operations or regular expressions for local parsing, and use only the provided tools for network or system access.`,
      { global: missingGlobal },
    );
  }
  const guidance: Partial<Record<string, string>> = {
    CODE_MODE_TIMEOUT:
      "Reduce the number of sources, run independent calls with Promise.all, or split discovery and document reading into two visible Code Mode calls. Do not repeat identical input.",
    CODE_MODE_CPU_TIMEOUT:
      "Simplify local computation and reduce loops or transformations before issuing a new visible Code Mode call.",
    CODE_MODE_DETACHED_BRIDGE_REQUEST:
      "Await every tool call or include it in an awaited Promise.all before returning from Code Mode.",
    CODE_MODE_BRIDGE_LIMIT:
      "Reduce the number of nested tool calls and filter or batch inputs before issuing a new visible Code Mode call.",
    CODE_MODE_SOURCE_TOO_LARGE:
      "Shorten the generated program and move repeated logic into small local helper functions.",
    CODE_MODE_TOOL_APPROVAL_REQUIRED:
      "This tool requires approval and cannot run inside Code Mode. Call it directly from the primary agent instead.",
    CODE_MODE_TOOL_APPROVAL_DENIED:
      "The nested tool approval was denied. Keep approval-dependent tools on the primary agent's direct-call path.",
  };
  const recovery = guidance[code];
  return recovery ? new CodeModeGuidanceError(code, `${error.message} ${recovery}`, details) : error;
}

export function createCodeModeManifest(examples: readonly string[] = [], scopes: readonly CodeModeScope[] = []) {
  const programs = new Map(scopes.map((scope) => [scope.pluginId, Object.freeze({ ...scope })]));
  if (programs.size !== scopes.length) throw new Error("Duplicate Code Mode scope");
  const scoped = programs.size > 0;
  const guide = scopes.map((s) => s.pluginId + "\n" + s.guide).join("\n\n");
  const settings = new Map(
    scopes.flatMap((s) =>
      s.optionsSchema ? [[s.pluginId, z.fromJSONSchema(s.optionsSchema as z.core.JSONSchema.JSONSchema)] as const] : [],
    ),
  );
  const input = z
    .strictObject({
      js: z.string().min(1),
      plugin: z.string().optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
    .refine(({ plugin, options }) => {
      if (plugin === undefined) return options === undefined;
      if (!programs.has(plugin)) return false;
      const schema = settings.get(plugin);
      return schema ? schema.safeParse(options ?? {}).success : options === undefined;
    }, "Unavailable program scope or invalid plugin options");
  function schema(description: string) {
    const options = scopes.flatMap((s) => (s.optionsSchema ? [{ ...s.optionsSchema, title: s.pluginId }] : []));
    const properties: Record<string, JSONSchema7> = { js: { type: "string", minLength: 1, description } };
    if (scoped) properties.plugin = { type: "string", enum: [...programs.keys()] };
    if (options.length) properties.options = options.length === 1 ? options[0]! : { anyOf: options };
    return jsonSchema<z.infer<typeof input>>(
      { type: "object", properties, required: ["js"], additionalProperties: false },
      {
        validate(value) {
          const parsed = input.safeParse(value);
          return parsed.success ? { success: true, value: parsed.data } : { success: false, error: parsed.error };
        },
      },
    );
  }
  const compact = schema(
    scoped
      ? 'Omit plugin for read-only tools. Use tool_search with query "code_mode" for plugin signatures.'
      : "Async code using the listed read tools.",
  );
  const base = codeModeTool({
    toolDiscovery: "description",
    executionPolicy: { timeoutMs: CODE_MODE_WALL_CLOCK_LIMIT_MS },
  });
  const caller = transformToolPreservingCaller(base, (definition) => {
    const execute = definition.execute!;
    return {
      ...definition,
      inputSchema: compact,
      ...(scoped && { strict: false }),
      description: [
        scoped
          ? "For an active plugin, set plugin to its exact ID. Await actions in order. A failure stops the program. Without plugin, these read-only rules apply:"
          : "",
        definition.description,
        CODE_MODE_GUIDANCE,
      ]
        .filter(Boolean)
        .join("\n"),
      inputExamples: [...(definition.inputExamples ?? []), ...examples.map((js) => ({ input: { js } }))],
      async execute(value: unknown, options: RuntimeToolExecutionOptions) {
        const { js, plugin, options: args } = input.parse(value);
        if (plugin !== undefined) return runScopedProgram(programs.get(plugin)!, js, args ?? {}, options);
        try {
          return await execute({ js } as never, options);
        } catch (error) {
          options.abortSignal?.throwIfAborted();
          throw codeModeFailure(error);
        }
      },
      toModelOutput({ input, output }: { input: { plugin?: string }; output: unknown }) {
        const scope = input.plugin ? programs.get(input.plugin) : undefined;
        return scope?.toModelOutput?.(output) ?? { type: "json", value: (output ?? null) as JSONValue };
      },
    } as ToolSet[string];
  });
  const manifest = defineAgentTool(
    "code_mode",
    caller,
    {
      capability: "search",
      codeModeCaller: true,
      effect: "read",
      trust: "open-world",
      execution: "inline",
      codeModeScopes: scopes.map(({ pluginId, digest }) => ({ pluginId, digest })),
    },
    { summary: "Use JavaScript to combine eligible reads or run a sequential program in one active plugin." },
  );
  if (scoped) {
    manifest.discoveryScope = "turn";
    manifest.discoveredInputSchema = schema(guide);
  }
  return manifest;
}
