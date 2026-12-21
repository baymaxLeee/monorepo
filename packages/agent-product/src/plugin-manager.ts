import {
  createSkillCatalog,
  preparePlugins,
  type AgentPluginContext,
  type PluginRuntimeOptions,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { callTurn, defineAgentTool, toolOutcomeData, ToolBlockedError, type SessionView } from "@repo/runtime-core";
import { tool } from "ai";
import { z } from "zod";

type Entry = ReturnType<typeof preparePlugins>[number];

function pluginLoader(entries: ReadonlyMap<string, Entry>, signal: AbortSignal) {
  const index = Array.from(entries, ([id, entry]) => id + " — " + entry.inventory.description);
  return defineAgentTool(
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
          skills: entry.skills.map(({ name, description }) => ({ name, description })),
        };
      },
    }),
    { capability: "external", effect: "read", trust: "closed", execution: "inline", source: "builtin" },
    { summary: "Load a plugin by ID and list its tools and skills.", parallelizable: false },
    { exposure: "direct-model-only" },
  );
}

/** One physical attempt owns the handles. Only committed results in this Turn select a package. */
export class PluginManager {
  constructor(private readonly options: PluginRuntimeOptions = {}) {}
  async load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet> {
    await using acquired = new AsyncDisposableStack();
    const lifetime = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    const handles = new AsyncDisposableStack();
    acquired.defer(() => handles.disposeAsync());
    const packages = preparePlugins(snapshot, context, handles, signal, this.options);
    const entries = new Map(packages.map((entry) => [entry.inventory.id, entry]));
    const workspace = context.skillSource?.skills ?? [];
    const skills = [...workspace, ...packages.flatMap((item) => item.skills)];
    const resolveSkills = createSkillCatalog({ ...context.skillSource, skills }, signal);
    const active = context.skillSource?.activeSkillName;
    const selectedSkill = skills.find((skill) => skill.name === active);
    const explicit = packages.find((entry) => entry.skills.some((skill) => skill.name === active));
    const loader = entries.size ? [pluginLoader(entries, signal)] : [];
    const history = context.skillSource?.history;
    const scopes = new Map<string, ReturnType<ResolvedPluginSet["project"]>>();
    // Scope reconstruction also runs at the issuer's original position for retries and approval recovery.
    function project(view?: SessionView, before = 0) {
      const selected = new Set<string>();
      if (explicit) selected.add(explicit.inventory.id);
      if (view)
        for (const call of Object.values(view.calls)) {
          if (
            call.capability.name !== "load_plugin" ||
            call.outcome !== "completed" ||
            call.closedAt === undefined ||
            call.closedAt >= before ||
            callTurn(view, call) !== (history?.turnId ?? view.session.latestTurnId)
          )
            continue;
          const receipt = toolOutcomeData(call.output);
          if (
            !receipt ||
            typeof receipt !== "object" ||
            !("id" in receipt) ||
            typeof receipt.id !== "string" ||
            !("digest" in receipt) ||
            !entries.has(receipt.id) ||
            entries.get(receipt.id)!.digest !== receipt.digest
          )
            throw new Error("Mismatched plugin activation receipt");
          selected.add(receipt.id);
        }
      const enabled = packages.filter((entry) => selected.has(entry.inventory.id));
      const key = JSON.stringify(enabled.map((entry) => entry.inventory.id));
      const cached = scopes.get(key);
      if (cached) return cached;
      const catalog = resolveSkills([...workspace, ...enabled.flatMap((entry) => entry.skills)]);
      const manifests = [
        ...loader,
        ...catalog.manifests,
        ...enabled.flatMap((entry) =>
          entry.open().map((manifest) => ({ ...manifest, discoveryScope: "turn" as const })),
        ),
      ];
      const scope = { key, manifests, skills: catalog.skills };
      scopes.set(key, scope);
      return scope;
    }
    const initial = project();
    const resources = acquired.move();
    return {
      snapshotId: snapshot.snapshotId,
      snapshotDigest: snapshot.snapshotDigest,
      packages: packages.map((entry) => entry.inventory),
      manifests: initial.manifests,
      skills: initial.skills,
      project,
      instructions: explicit?.instructions ? [explicit.instructions] : [],
      selectedSkill,
      async dispose() {
        lifetime.abort();
        await resources.disposeAsync();
      },
    };
  }
}
