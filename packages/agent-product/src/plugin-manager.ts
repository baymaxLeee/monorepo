import {
  preparePlugins,
  type AgentPluginContext,
  type PluginRuntimeOptions,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
} from "@repo/agent-plugins";
import { cliDirectory, shellClis } from "@repo/agent-plugins/cli";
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
    const listings = packages.map(
      ({ inventory: { id, description }, digest, instructions, tools, skills, discoverSkills }) => ({
        id,
        description,
        digest,
        instructions,
        tools,
        discoverSkills,
        skills: skills.map(({ name, description }) => ({ name, description })),
      }),
    );
    const discovery = createPluginDiscovery(listings, signal);
    const workspace = context.skillSource?.skills ?? [];
    const skills = [...workspace, ...packages.flatMap((item) => item.skills)];
    const history = context.skillSource?.history?.view;
    const restored = discovery.project(history, history?.position);
    const historical = packages.flatMap(
      (entry) => restored.discovered.get(entry.inventory.id)?.map(entry.bindSkill) ?? [],
    );
    const resolveSkills = createSkillCatalog({ ...context.skillSource, skills: [...skills, ...historical] }, signal);
    const active = context.skillSource?.activeSkillName;
    const selectedSkill = skills.find((skill) => skill.name === active);
    const explicit = packages.find((entry) => entry.skills.some((skill) => skill.name === active));
    const scopes = new Map<string, ReturnType<ResolvedPluginSet["project"]>>();
    // Scope reconstruction also runs at the issuer's original position for retries and approval recovery.
    function project(view?: SessionView, before = 0) {
      const { selected, unavailable, discovered } = discovery.project(view, before);
      if (explicit) selected.add(explicit.inventory.id);
      const enabled = packages.filter((entry) => selected.has(entry.inventory.id));
      const blocked = [...unavailable].sort();
      const key = JSON.stringify([enabled.map((entry) => entry.inventory.id), blocked, [...discovered]]);
      const cached = scopes.get(key);
      if (cached) return cached;
      const catalog = resolveSkills(
        [...workspace, ...enabled.flatMap((entry) => entry.skills)].map((skill) => skill.name),
        enabled.flatMap((entry) => discovered.get(entry.inventory.id)?.map(entry.bindSkill) ?? []),
      );
      const available =
        unavailable.size || discovered.size
          ? createPluginDiscovery(
              listings
                .filter((item) => !unavailable.has(item.id))
                .map((item) => {
                  const refs = discovered.get(item.id);
                  return refs ? { ...item, discoverSkills: async () => refs } : item;
                }),
              signal,
            )
          : discovery;
      const accessible = enabled.filter((entry) => !unavailable.has(entry.inventory.id));
      const programInstructions = accessible.flatMap((entry) =>
        entry.programInstructions ? [entry.programInstructions] : [],
      );
      const manifests = [
        ...available.manifests,
        ...catalog.manifests,
        ...accessible.flatMap((entry) =>
          entry.open().manifests.map((manifest) => ({ ...manifest, discoveryScope: "turn" as const })),
        ),
      ];
      const commands = shellClis(...accessible.map(({ inventory }) => inventory));
      const scope = {
        key,
        manifests,
        skills: catalog.skills,
        unavailable: blocked,
        programInstructions,
        shellClis: commands.map(cliDirectory),
      };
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
      shellClis: initial.shellClis,
      skills: initial.skills,
      project,
      instructions: [discovery.instructions(explicit?.inventory.id), explicit?.instructions].filter(
        (text): text is string => !!text,
      ),
      selectedSkill,
      async dispose() {
        lifetime.abort();
        await resources.disposeAsync();
      },
    };
  }
}
