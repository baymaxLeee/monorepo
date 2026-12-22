import { tool } from "ai";
import { z } from "zod";

import { INSTRUCTION_SECTION_TAGS } from "../../context/instructions/section-tags.js";
import { escapeXmlText, xmlSection } from "../../context/instructions/xml.js";
import { callTurn } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { defineAgentTool, toolPolicyFromMetadata } from "../core/manifest.js";
import { toolOutcomeData, ToolBlockedError } from "../core/outcome.js";
import type { SkillListing } from "./load-skill.js";

/** Only authorized, public metadata crosses the discovery boundary. */
export interface PluginListing {
  id: string;
  description: string;
  digest: string;
  instructions: string;
  tools: readonly string[];
  skills: readonly SkillListing[];
}

const activation = z.object({ id: z.string().min(1), digest: z.string().min(1) });

/** A host extension has lost its execution capability for the rest of the Turn. */
export class PluginUnavailableError extends ToolBlockedError {
  static readonly code = "PLUGIN_UNAVAILABLE_FOR_TURN";
  constructor(source: string, message: string) {
    super({ code: PluginUnavailableError.code, source, message, retryable: false });
  }
}

export function createPluginDiscovery(plugins: readonly PluginListing[], signal: AbortSignal) {
  const entries = new Map(plugins.map((item) => [item.id, item]));
  if (entries.size !== plugins.length) throw new Error("Duplicate plugin listing");
  const index = plugins.map(({ id, description }) => id + " — " + description.replace(/\s+/gu, " "));
  const manifest = defineAgentTool(
    "load_plugin",
    tool({
      description: [
        "Select a plugin relevant to the task. Use its exact ID, then inspect its guidance and discover individual tools with tool_search. Load multiple plugins for combined tasks.",
        ...index,
      ].join("\n"),
      inputSchema: z.strictObject({ id: z.string().min(1) }),
      execute: async ({ id }, { abortSignal }) => {
        signal.throwIfAborted();
        abortSignal?.throwIfAborted();
        const entry = entries.get(id);
        if (!entry)
          throw new ToolBlockedError({
            code: "PLUGIN_NOT_AVAILABLE",
            message: "Plugin not available",
            retryable: false,
            source: "plugin",
          });
        return {
          id,
          digest: entry.digest,
          instructions: entry.instructions,
          tools: entry.tools,
          skills: entry.skills,
        };
      },
    }),
    { capability: "external", effect: "read", trust: "closed", execution: "inline", source: "builtin" },
    { summary: "Load a plugin by ID and list its tools and skills.", parallelizable: false },
    { exposure: "direct-model-only" },
  );
  return {
    manifests: entries.size ? [manifest] : [],
    instructions(activeAtStart?: string) {
      if (!entries.size) return null;
      const lines = [
        "Check the plugin descriptions in load_plugin even when the user does not name a plugin.",
        "When a plugin directly supports the request, activate it first unless already active this turn. Wait for its result before trying shell commands or web requests for the same task.",
        "Use its guidance within the user's requested scope. Load relevant skills with load_skill and find individual tools by exact name with tool_search.",
        "Search cannot find tools from inactive plugins. Check this list before reporting a missing capability.",
      ];
      for (const id of entries.keys()) {
        const action = id === activeAtStart ? id + " (active at turn start)" : `load_plugin(${JSON.stringify({ id })})`;
        lines.push("- " + escapeXmlText(action));
      }
      return xmlSection(INSTRUCTION_SECTION_TAGS.availablePlugins, lines.join("\n"));
    },
    /** Reconstruct the issuing catalog, including terminal failures of nested calls. */
    project(view?: SessionView, before = 0) {
      const selected = new Set<string>();
      const unavailable = new Set<string>();
      const turnId = view?.selection === undefined ? view?.session.latestTurnId : view.selection?.turnId;
      if (!view || !turnId) return { selected, unavailable };
      for (const call of Object.values(view.calls)) {
        if (call.closedAt === undefined || call.closedAt >= before) continue;
        if (call.capability.name === manifest.name && call.outcome === "completed") {
          if (callTurn(view, call) !== turnId) continue;
          const { id, digest } = activation.parse(toolOutcomeData(call.output));
          if (entries.get(id)?.digest !== digest) throw new Error("Mismatched plugin activation receipt");
          selected.add(id);
        } else if (call.outcome === "failed" && call.error?.code === PluginUnavailableError.code) {
          // Trust the issued policy, never an ID supplied in a tool's response.
          const policy = toolPolicyFromMetadata(call.capability.metadata);
          if (
            policy?.source === "extension" &&
            policy.pluginId &&
            entries.has(policy.pluginId) &&
            callTurn(view, call) === turnId
          )
            unavailable.add(policy.pluginId);
        }
      }
      return { selected, unavailable };
    },
  };
}
