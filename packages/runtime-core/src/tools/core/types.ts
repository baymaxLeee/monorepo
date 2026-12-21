import type { ToolExecutionOptions, ToolSet } from "ai";

/** The registry binds this callback to the admitted Call, never to model input. */
export type RuntimeToolExecutionOptions<Context = unknown> = ToolExecutionOptions<Context> & {
  reportProgress?(value: unknown): void;
};

export type RuntimeToolContext = { sessionId: string; attemptEpoch: string };

export type ToolCapability =
  | "search"
  | "files"
  | "planning"
  | "interaction"
  | "delegation"
  | "media"
  | "memory"
  | "external";

export type ToolEffect = "read" | "write" | "add" | "update" | "destructive" | "none" | "unknown";
export type ToolTrust = "closed" | "private-untrusted" | "open-world" | "unknown";
export type ToolExecution = "client" | "inline" | "durable";
export type ToolSource = "builtin" | "skill" | "mcp" | "extension";
export type ToolAvailability = "available" | "requires-configuration";

/** Independent model-facing surfaces. A tool stays executable only on the
 * surfaces selected by its exposure; registration alone grants no visibility. */
export type ToolExposure =
  | "direct"
  | "deferred"
  | "deferred-model-only"
  | "direct-model-only"
  | "code-mode-only"
  | "hidden";

export type ToolSourceProjection =
  | { kind: "fetched-page" }
  | { kind: "url-results" }
  | { kind: "document-results"; resolver: string };

export interface AgentToolPolicy {
  capability: ToolCapability;
  callableByCodeMode?: boolean;
  codeModeCaller?: boolean;
  codeModeScopes?: { pluginId: string; digest: string }[];
  effect: ToolEffect;
  trust: ToolTrust;
  execution: ToolExecution;
  source: ToolSource;
  pluginId?: string;
  /** Scope plugin approval to an authenticated tool registration. */
  pluginApprovalKey?: { readonly digest: string; readonly session: boolean };
  sourceProjection?: ToolSourceProjection;
  streaming?: boolean;
  uiKind?: "artifact" | "ask-user" | "todo-list" | "terminal" | "subagent";
}

export interface AgentToolPlanning {
  summary: string;
  constraints?: string[];
  prerequisites?: string[];
  parallelizable?: boolean;
}

export interface AgentToolManifest {
  name: string;
  tool?: ToolSet[string];
  exposure: ToolExposure;
  /** Limit deferred tool discovery to the active Turn instead of the full conversation. */
  discoveryScope?: "turn";
  /** A direct tool can expand its argument guide after an exact tool_search hit. */
  discoveredInputSchema?: ToolSet[string]["inputSchema"];
  policy: AgentToolPolicy;
  planning: AgentToolPlanning;
  availability: ToolAvailability;
}
