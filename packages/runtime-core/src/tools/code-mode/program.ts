import { experimental_runCodeMode as runCodeMode, type CodeModeToolSet } from "@ai-sdk/code-mode";
import type { JSONSchema7 } from "@ai-sdk/provider";
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { z } from "zod";

import type { RuntimeToolExecutionOptions } from "../core/types.js";

export type ProgramMethods = Record<string, (input: unknown, signal: AbortSignal) => Promise<unknown>>;

/** Only the core receives source code. The scope supplies validated operations and owns its session. */
export interface CodeModeScope {
  readonly pluginId: string;
  readonly digest: string;
  readonly guide: string;
  readonly timeoutMs: number;
  readonly optionsSchema?: JSONSchema7;
  withTools(
    settings: Record<string, unknown>,
    signal: AbortSignal,
    options: Pick<RuntimeToolExecutionOptions, "toolCallId" | "reportProgress">,
    run: (methods: ProgramMethods, signal: AbortSignal) => Promise<unknown>,
  ): Promise<unknown>;
  toModelOutput?(output: unknown): ToolResultOutput;
}

/** An approved program has one isolated bridge. Never retry, interleave or leave a pending action behind. */
export async function runScopedProgram(
  scope: CodeModeScope,
  js: string,
  settings: Record<string, unknown>,
  options: RuntimeToolExecutionOptions,
) {
  const lifetime = new AbortController();
  const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, lifetime.signal]) : lifetime.signal;
  let started = false;
  const reportProgress = (value: unknown) => {
    if (!signal.aborted) options.reportProgress?.(value);
  };
  try {
    signal.throwIfAborted();
    return await scope.withTools(
      settings,
      signal,
      { toolCallId: options.toolCallId, reportProgress },
      async (methods, sessionSignal) => {
        signal.throwIfAborted();
        if (started) throw new Error("Program already dispatched");
        started = true;
        const end = new AbortController();
        const abortSignal = AbortSignal.any([signal, sessionSignal, end.signal]);
        const tools: CodeModeToolSet = Object.create(null);
        let pending: Promise<unknown> | undefined;
        for (const [name, invoke] of Object.entries(methods)) {
          tools[name] = {
            // The adapter validates exactly the same inputs as its direct actions, including optional arguments.
            inputSchema: z.unknown(),
            execute(input, child) {
              const active = child.abortSignal ? AbortSignal.any([abortSignal, child.abortSignal]) : abortSignal;
              pending = Promise.resolve()
                .then(() => {
                  active.throwIfAborted();
                  return invoke(input, active);
                })
                .catch((error: unknown) => {
                  end.abort(error);
                  throw error;
                });
              return pending;
            },
          };
        }
        try {
          const result = await runCodeMode({
            js,
            tools,
            toolExecutionOptions: { abortSignal },
            options: { executionPolicy: { timeoutMs: scope.timeoutMs, maxInFlightBridgeRequests: 1 } },
          });
          abortSignal.throwIfAborted();
          return result ?? null;
        } catch (cause) {
          abortSignal.throwIfAborted();
          throw cause;
        } finally {
          end.abort();
          await pending?.catch(() => {});
        }
      },
    );
  } finally {
    lifetime.abort();
  }
}
