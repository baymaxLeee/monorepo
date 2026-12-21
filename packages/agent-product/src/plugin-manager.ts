import {
  preparePlugins,
  type AgentPluginContext,
  type PluginRuntimeOptions,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { createSkillCatalog, createPluginDiscovery, type SessionView } from "@repo/runtime-core";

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
    const discovery = createPluginDiscovery(
      packages.map(({ inventory: { id, description }, digest, instructions, tools, skills }) => ({
        id,
        description,
        digest,
        instructions,
        tools,
        skills: skills.map(({ name, description }) => ({ name, description })),
      })),
      signal,
    );
    const workspace = context.skillSource?.skills ?? [];
    const skills = [...workspace, ...packages.flatMap((item) => item.skills)];
    const resolveSkills = createSkillCatalog({ ...context.skillSource, skills }, signal);
    const active = context.skillSource?.activeSkillName;
    const selectedSkill = skills.find((skill) => skill.name === active);
    const explicit = packages.find((entry) => entry.skills.some((skill) => skill.name === active));
    const scopes = new Map<string, ReturnType<ResolvedPluginSet["project"]>>();
    // Scope reconstruction also runs at the issuer's original position for retries and approval recovery.
    function project(view?: SessionView, before = 0) {
      const selected = view ? discovery.selected(view, before) : new Set<string>();
      if (explicit) selected.add(explicit.inventory.id);
      const enabled = packages.filter((entry) => selected.has(entry.inventory.id));
      const key = JSON.stringify(enabled.map((entry) => entry.inventory.id));
      const cached = scopes.get(key);
      if (cached) return cached;
      const catalog = resolveSkills(
        [...workspace, ...enabled.flatMap((entry) => entry.skills)].map((skill) => skill.name),
      );
      const opened = enabled.map((entry) => entry.open());
      const programs = opened.flatMap((entry) => (entry.program ? [entry.program] : []));
      const manifests = [
        ...discovery.manifests,
        ...catalog.manifests,
        ...opened.flatMap((entry) =>
          entry.manifests.map((manifest) => ({ ...manifest, discoveryScope: "turn" as const })),
        ),
      ];
      const scope = { key, manifests, programs, skills: catalog.skills };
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
      programs: initial.programs,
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
