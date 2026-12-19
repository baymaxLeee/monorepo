// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { randomBytes } from "node:crypto";

import { CodeModeToolError, experimental_runCodeMode as runCodeMode, type CodeModeToolSet } from "@ai-sdk/code-mode";
import type { JSONSchema7 } from "@ai-sdk/provider";
import { jsonSchema } from "ai";
import { z } from "zod";

import { DEADLINE_MS, type BrowserSession, type BrowserToolContext } from "../lib/browser.js";
import { DEFAULT_CONDITION_MS, pageContent } from "../lib/catalog.js";
import { renderToolSignature } from "../lib/signature.js";

interface Action {
  name: string;
  core: boolean;
  description: string;
  effect: "read" | "unknown";
  inputSchema: JSONSchema7;
  invoke(input: Record<string, unknown>, ctx: BrowserToolContext): Promise<unknown>;
}

function guidance(cause: unknown) {
  if (cause instanceof CodeModeToolError) {
    const details = cause.details;
    const method = details && typeof details === "object" && "toolName" in details ? details.toolName : undefined;
    if (method === "eval")
      return "tools.eval is unavailable. Use tools.snapshot, tools.get_text, tools.get_attr, tools.get_box and tools.get_styles for inspection.";
    if (method === "is")
      return "Use (await tools.is_visible({selector})).visible or (await tools.is_checked({selector})).checked.";
    return "Use the methods listed by browser__code_mode or look up a signature with tools.search({query}).";
  }
  return "Use an async function body and await each browser method in order.";
}

function failure(cause: unknown, steps: readonly string[], message: string, hint: string) {
  // Never copy exceptions, selectors or page data into the trusted error channel.
  const progress = steps.length
    ? `Completed ${steps.length} actions: ${steps.slice(0, 32).join(", ")}${steps.length > 32 ? ", …" : ""}.`
    : "";
  return new Error(
    [message, progress, hint, "Check the current page before repeating any action."].filter(Boolean).join(" "),
    { cause },
  );
}

export function codeMode(actions: readonly [Action, string?][]) {
  const available = actions.map(([action, output = "unknown"]) => {
    const optionalInput =
      (action.effect === "read" || action.name === "reload") && !action.inputSchema.required?.length;
    return {
      ...action,
      core:
        action.core || ["reload", "find", "get_html", "get_count", "is_checked", "is_visible"].includes(action.name),
      optionalInput,
      signature: renderToolSignature(action, output, optionalInput),
      schema: z.fromJSONSchema(action.inputSchema as z.core.JSONSchema.JSONSchema),
    };
  });
  // Discovery is local to this program's allowlist. A search cannot grant new
  // capabilities or start a browser, and is not a step on the page.
  const deferred = available.filter((action) => !action.core);
  const search: CodeModeToolSet[string] = {
    inputSchema: z.object({ query: z.string() }).strict(),
    execute(input) {
      const { query } = input as { query: string };
      const term = query.trim().toLowerCase();
      return deferred
        .filter(({ name, description }) => name.includes(term) || description.toLowerCase().includes(term))
        .map(({ name, description, signature }) => ({ name, description, signature }));
    },
  };
  return {
    name: "code_mode",
    effect: "unknown" as const,
    deferred: false,
    approval: "once" as const,
    description: [
      "Batch the entire known sequence, including intermediate checks, in ONE js async function body. Await tools.NAME(input) in order on one page. Return one JSON value. Failed steps stop the program even in try/catch.",
      "Use only listed methods. No Promise.all, DOM, tools.eval, fetch, timers, imports or filesystem. Actions are already synchronized. Never add sleeps between inputs, clicks or views.",
      "Prefer one compact snapshot per view over per-row tool calls or regex parsing. Use fresh @refs or CSS verified with get_count. Use get_count for absence checks. is_visible and is_checked require an existing element. Double-click the editable text itself.",
      "Use tools.check({selector}) and tools.uncheck({selector}) for checkbox state changes, including select-all. Never click a hidden input. For a custom toggle, click its visible label and verify with tools.is_checked({selector}).",
      'Use tools.find({locator:"role",value:"button",name:"Save",action:"click"}) for named controls. Only tools.search takes query. Reload via await tools.reload() and read a fresh snapshot.',
      "Only wait for a known new condition when the page is still loading. Never wait for guessed text or input values. Condition timeoutMs defaults to " +
        DEFAULT_CONDITION_MS +
        " ms.",
      'With confirmed selectors, collect several views together: const views = []; for (const selector of ["#first","#second","#all"]) { await tools.click({selector}); views.push((await tools.snapshot({interactive:false,compact:true})).snapshot); } return views;',
      ...available.filter((action) => action.core).map((action) => action.signature),
      'For additional methods, await tools.search({query:"hover"}) returns matching {name, description, signature} entries. An empty query lists all additional methods. Call them directly when known: ' +
        deferred.map((action) => action.name).join(", ") +
        ".",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: { js: { type: "string", minLength: 1, description: "Async function body with await and return." } },
      required: ["js"],
      additionalProperties: false,
    } satisfies JSONSchema7,
    async execute({ js }: Record<string, unknown>, session: BrowserSession, signal: AbortSignal) {
      if (typeof js !== "string" || !js.trim()) throw new Error("Expected a browser program.");
      // Hold the same session queue slot for the whole program. Nested actions
      // use the catalog implementation without acquiring that slot again.
      return session.run(signal, async (ctx) => {
        const end = new AbortController();
        const abortSignal = AbortSignal.any([ctx.abortSignal, end.signal]);
        const steps: string[] = [];
        const tools: CodeModeToolSet = Object.create(null);
        tools.search = search;
        // The SDK permits only one in-flight bridge call here. Drain it before
        // releasing the session even when the program exits without awaiting it.
        let pending: Promise<unknown> | undefined;
        for (const action of available) {
          tools[action.name] = {
            inputSchema: jsonSchema(action.inputSchema),
            execute(input, options) {
              const childSignal = options.abortSignal
                ? AbortSignal.any([abortSignal, options.abortSignal])
                : abortSignal;
              const run = async () => {
                childSignal.throwIfAborted();
                // Check the published schema without injecting defaults into the CLI request.
                const args = input === undefined && action.optionalInput ? {} : input;
                action.schema.parse(args);
                const data = await action.invoke(args as Record<string, unknown>, {
                  ...ctx,
                  abortSignal: childSignal,
                });
                steps.push(action.name);
                return data;
              };
              pending = run().catch((cause: unknown) => {
                const hint =
                  cause instanceof z.ZodError
                    ? "Expected " + action.signature + "."
                    : action.name.startsWith("wait_for_")
                      ? "Read a fresh snapshot. Do not repeat the action or wait for guessed content."
                      : "selector" in (action.inputSchema.properties ?? {})
                        ? "Use a fresh snapshot ref or verify a CSS selector with tools.get_count. For checkboxes use tools.check or tools.uncheck. For covered inputs inspect the visible label."
                        : "";
                const error = failure(cause, steps, `Browser step ${steps.length + 1} (${action.name}) failed.`, hint);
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
            options: { executionPolicy: { timeoutMs: DEADLINE_MS, maxInFlightBridgeRequests: 1 } },
          });
          abortSignal.throwIfAborted();
          // A program can combine pages. Its content boundary must be unknown to the program.
          return {
            result: result ?? null,
            steps,
            _boundary: { origin: "unknown", nonce: randomBytes(16).toString("hex") },
          };
        } catch (cause) {
          abortSignal.throwIfAborted();
          throw failure(cause, steps, "Browser program failed.", guidance(cause));
        } finally {
          end.abort();
          await pending?.catch(() => {});
        }
      });
    },
    toModelOutput(output: unknown) {
      return pageContent(output);
    },
  };
}
