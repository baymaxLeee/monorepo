// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { setTimeout as delay } from "node:timers/promises";

import { AGENT_BROWSER_SANDBOX_VERSION } from "@agent-browser/sandbox";
import catalog from "@agent-browser/sandbox/mcp-tools.json" with { type: "json" };
import type { JSONSchema7 } from "@ai-sdk/provider";

import { afterOpen } from "../instructions.js";
import type { BrowserSession, BrowserToolContext, ContentBoundary } from "./browser.js";
import { DEFAULT_CONDITION_MS, timeout } from "./condition.js";
import { interact, scroll } from "./interaction.js";
import { interactions, OBSERVATIONS, PREFIX } from "./operations.js";
import { snapshotResult } from "./snapshot.js";

// Keep the common page operations inside the program. Individual commands remain searchable.
const DIRECT = new Set(["open", "open_isolated", "snapshot", "screenshot", "read", "close"]);
const initialObservation = {
  type: "boolean",
  default: true,
  description: "Return the initial page controls with navigation. Set false to skip the observation.",
} satisfies JSONSchema7;
const APP_OWNED_ARGUMENTS = new Set([
  "allowedDomains",
  "caCert",
  "capture",
  "headed",
  "path",
  "screenshotDir",
  "relaunch",
  "webgpu",
  "webmcp",
  "clearCaCert",
  "extraArgs",
  "idleTimeout",
  "namespace",
  "restore",
  "restoreCheckFn",
  "restoreCheckText",
  "restoreCheckUrl",
  "restoreSave",
  "session",
  "useSystemCa",
]);

type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
interface JsonObject {
  readonly [key: string]: JsonValue;
}

interface CatalogTool {
  readonly profiles: readonly string[];
  readonly description: string;
  readonly inputSchema: {
    readonly [key: string]: unknown;
    readonly properties?: Readonly<Record<string, unknown>>;
    readonly required?: readonly string[];
  };
  readonly name: string;
}

const TOOLS = new Map((catalog.tools as readonly CatalogTool[]).map((tool) => [tool.name.slice(PREFIX.length), tool]));

export interface CatalogToolOptions {
  /** Override CLI wording when the extension delivers a different result. */
  readonly description?: string;
  /** Catalog arguments of this tool the model may not set, on top of the shared app-owned ones. */
  readonly hiddenArguments?: readonly string[];
  /** Retry once after a transient CDP race, such as a snapshot taken mid-navigation. */
  readonly retryOnCdpError?: boolean;
}

/** A browser tool for one agent-browser MCP tool, with its schema and description from the catalog. */
export function catalogTool(name: string, options: CatalogToolOptions = {}) {
  const isolated = name === "open_isolated";
  const tool = TOOLS.get(isolated ? "open" : name);
  if (tool === undefined) {
    throw new Error(`agent-browser ${AGENT_BROWSER_SANDBOX_VERSION} has no MCP tool named ${PREFIX}${name}.`);
  }
  const hidden = new Set([...APP_OWNED_ARGUMENTS, ...(options.hiddenArguments ?? [])]);
  const properties = { ...tool.inputSchema.properties };
  const opening = tool.name === "agent_browser_open";
  if (opening) properties.observe = initialObservation;
  if (name === "set_viewport") {
    properties.width = properties.height = { type: "integer", minimum: 1 };
  }
  const condition = properties.waitTimeoutMs;
  if (condition) hidden.add("waitTimeoutMs");
  const inputSchema = modelSchema({ ...tool.inputSchema, properties }, hidden) as JSONSchema7;
  if (interactions.has(name)) {
    inputSchema.properties = { ...inputSchema.properties, timeoutMs: timeout };
  }
  if (condition) {
    inputSchema.properties = {
      ...inputSchema.properties,
      timeoutMs: { ...condition, default: DEFAULT_CONDITION_MS },
    };
  }
  const invoke = async (input: Record<string, unknown>, ctx: BrowserToolContext) => {
    const args = Object.fromEntries(
      Object.entries(input).filter(([key]) => !hidden.has(key) && Object.hasOwn(properties, key)),
    );
    // Never launch a browser after silently discarding a requested constraint.
    if (opening) {
      if (Object.keys(args).length !== Object.keys(input).length)
        throw new Error("Unsupported browser open arguments. Use only the tool's declared navigation options.");
      args.observe ??= initialObservation.default;
    }
    if (condition) {
      // MCP timeoutMs kills the CLI subprocess but leaves its daemon waiting.
      // Only waitTimeoutMs reaches the browser's actual condition check.
      args.waitTimeoutMs = args.timeoutMs ?? DEFAULT_CONDITION_MS;
      delete args.timeoutMs;
    }
    if (ctx.demonstrate) {
      if (["click", "dblclick", "drag"].includes(name)) args.human ??= true;
      if (name === "type") args.delayMs ??= 35;
      if (name === "scroll") {
        const amount = args.amount ?? (properties.amount as JSONSchema7).default;
        if (typeof amount === "number") return scroll(ctx, args, amount);
      }
    }
    if (interactions.has(name)) return interact(name, args, input.timeoutMs, ctx);
    const call = () => ctx.call(tool.name, args, ctx.abortSignal, isolated);
    let data;
    try {
      data = await call();
    } catch (error) {
      if (!options.retryOnCdpError || !(error instanceof Error) || !error.message.includes("CDP error")) {
        throw error;
      }
      await delay(500, undefined, { signal: ctx.abortSignal });
      data = await call();
    }
    return name === "snapshot" ? snapshotResult(data) : data;
  };
  return {
    name,
    effect: OBSERVATIONS.has(name) ? ("read" as const) : ("unknown" as const),
    description: options.description ?? tool.description,
    inputSchema,
    core: tool.profiles.includes("core"),
    async execute(input: Record<string, unknown>, session: BrowserSession, signal: AbortSignal) {
      return session.run(signal, (ctx) => invoke(input, ctx));
    },
    invoke,
    deferred: !DIRECT.has(name),
    toModelOutput(output: unknown) {
      const page = pageContent(output);
      if (!opening || !output || typeof output !== "object" || !("observation" in output)) return page;
      return { ...page, value: page.value + "\n" + afterOpen };
    },
  };
}

export function pageContent(output: unknown, value?: unknown) {
  const { _boundary: boundary, ...data } = (output ?? {}) as { readonly _boundary?: ContentBoundary };
  if (!boundary) throw new Error("Missing browser content boundary");
  return {
    type: "text" as const,
    value: `--- AGENT_BROWSER_PAGE_CONTENT nonce=${boundary.nonce} origin=${JSON.stringify(boundary.origin)} ---\n${JSON.stringify(value ?? data)}\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=${boundary.nonce} ---`,
  };
}

function modelSchema(schema: CatalogTool["inputSchema"], hidden: ReadonlySet<string>): JsonObject {
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => !hidden.has(key)));
  const required = (schema.required ?? []).filter((key) => !hidden.has(key));
  return { ...schema, properties, required, additionalProperties: false } as JsonObject;
}
