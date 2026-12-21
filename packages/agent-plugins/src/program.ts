import type { JSONSchema7 } from "@ai-sdk/provider";
import {
  canonicalDigest,
  isToolOutcome,
  type AgentToolManifest,
  type CodeModeScope,
  type ProgramMethods,
  type ToolEffect,
} from "@repo/runtime-core";
import { z } from "zod";

import type { ExtensionTool } from "./extension.js";
import { freezeDeclaration } from "./immutable.js";
import type { PluginActivation } from "./types.js";

interface ProgramAdapter<Context> {
  readonly methods: readonly { name: string; inputSchema: JSONSchema7; effect: ToolEffect; optionalInput?: boolean }[];
  readonly optionsSchema?: JSONSchema7;
  withTools(context: Context, ...args: Parameters<CodeModeScope["withTools"]>): Promise<unknown>;
  toModelOutput?: CodeModeScope["toModelOutput"];
}

type ProgramSpec = Pick<CodeModeScope, "timeoutMs" | "guide">;
export type ProgramContribution<Context> = ProgramSpec &
  ({ readonly tools: readonly string[] } | ProgramAdapter<Context>);

interface Binding<Context> {
  context: () => Context;
  executors: ReadonlyMap<string, NonNullable<AgentToolManifest["tool"]>["execute"]>;
}

/** Ordinary tools only need an opt-in list. Stateful adapters can hold a session for the entire call. */
function fromTools<Context>(
  names: readonly string[],
  tools: readonly ExtensionTool<Context>[],
): ProgramAdapter<Binding<Context>> {
  const selected = names.map((name) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool || tool.uiKind || tool.toModelOutput) throw new Error("Unsupported program method: " + name);
    return tool;
  });
  return {
    methods: selected.map(({ name, inputSchema, effect }) => ({
      name,
      inputSchema,
      effect,
      optionalInput: !inputSchema.required?.length,
    })),
    async withTools({ executors }, _settings, signal, options, run) {
      const methods: ProgramMethods = Object.create(null);
      const steps: string[] = [];
      for (const tool of selected) {
        const execute = executors.get(tool.name);
        if (!execute) throw new Error("Missing program method: " + tool.name);
        methods[tool.name] = async (input, active) => {
          const result = await execute(input as never, {
            ...options,
            messages: [],
            context: undefined,
            abortSignal: active,
          });
          if (!isToolOutcome(result) || result.status !== "completed")
            throw new Error("Program method did not complete");
          steps.push(tool.name);
          return result.data;
        };
      }
      try {
        return { result: await run(methods, signal), steps };
      } catch (cause) {
        signal.throwIfAborted();
        throw new Error(
          "Program stopped after " + steps.length + " completed calls. Verify current state before continuing.",
          { cause },
        );
      }
    },
  };
}

function sessionAdapter<Context>({ withTools, ...spec }: ProgramAdapter<Context>): ProgramAdapter<Binding<Context>> {
  return { ...spec, withTools: (binding, ...args) => withTools(binding.context(), ...args) };
}

export function compileProgram<Context>(spec: ProgramContribution<Context>, tools: readonly ExtensionTool<Context>[]) {
  const { timeoutMs } = spec;
  const adapter: ProgramAdapter<Binding<Context>> =
    "tools" in spec ? fromTools(spec.tools, tools) : sessionAdapter(spec);
  const { withTools } = adapter;
  const methods = freezeDeclaration(structuredClone(adapter.methods));
  if (!methods.length || new Set(methods.map((m) => m.name)).size !== methods.length)
    throw new Error("Invalid program methods");
  const optionsSchema = adapter.optionsSchema && freezeDeclaration(structuredClone(adapter.optionsSchema));
  const toModelOutput = adapter.toModelOutput;
  const validators = methods.map(({ name, inputSchema, optionalInput }) => ({
    name,
    optionalInput,
    schema: z.fromJSONSchema(inputSchema as z.core.JSONSchema.JSONSchema),
  }));
  const guide =
    "tools" in spec
      ? [
          spec.guide,
          ...methods.map(
            (m) =>
              "tools." +
              m.name +
              " " +
              JSON.stringify(m.inputSchema, (key, value) =>
                key === "$schema" || key === "description" ? undefined : value,
              ),
          ),
        ].join("\n")
      : spec.guide;
  return {
    guide,
    declaration: { methods, timeoutMs, ...(optionsSchema && { optionsSchema }) },
    bind(
      {
        context,
        manifests,
        namespace,
      }: { context: () => Context; manifests: readonly AgentToolManifest[]; namespace: string },
      signal: AbortSignal,
      activation: PluginActivation,
      executionDigest: string,
    ): CodeModeScope {
      const executors = new Map(manifests.map((m) => [m.name.slice(namespace.length + 2), m.tool?.execute]));
      return Object.freeze<CodeModeScope>({
        pluginId: activation.pluginId,
        digest: canonicalDigest({ activation, executionDigest, name: "code_mode" }),
        guide,
        timeoutMs,
        optionsSchema,
        toModelOutput,
        withTools(settings, parent, options, run) {
          const active = AbortSignal.any([parent, signal]);
          active.throwIfAborted();
          return withTools({ context, executors }, settings, active, options, (supplied, sessionSignal) => {
            // Only actions covered by the approved registration can enter the bridge.
            if (Object.keys(supplied).length !== validators.length) throw new Error("Program methods changed");
            const checked: ProgramMethods = Object.create(null);
            for (const { name, optionalInput, schema } of validators) {
              const invoke = supplied[name];
              if (!Object.hasOwn(supplied, name) || typeof invoke !== "function")
                throw new Error("Program methods changed");
              checked[name] = async (input, child) => {
                const args = input === undefined && optionalInput ? {} : input;
                // Validate without injecting defaults into native requests.
                const parsed = schema.safeParse(args);
                if (!parsed.success)
                  throw Object.assign(new Error("Invalid program method input", { cause: parsed.error }), {
                    method: name,
                  });
                return invoke(args, child);
              };
            }
            return run(checked, sessionSignal);
          });
        },
      });
    },
  };
}
