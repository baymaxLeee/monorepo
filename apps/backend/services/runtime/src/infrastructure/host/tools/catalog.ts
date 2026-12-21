import { browserExtension } from "@repo/browser";
import {
  defineExtension,
  PluginManager,
  type AgentPluginContext,
  type ResolvedPluginSkillContribution,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  type SkillSource,
  createPortableToolRegistry,
  buildAgentToolRouter,
  type AgentToolManifest,
  type AuthorizationMode,
  type AgentToolPort,
  type MemoryDocumentBackend,
} from "@repo/runtime-core";

import { delegationToolContextSchema, type DelegationToolContext } from "../../../application/agent/tools/context.js";
import type { ToolGrant } from "../../../application/capability.js";
import { RequestError } from "../../../application/errors.js";
import { search } from "../../clients/tools.js";
import { createCloudToolAdapters } from "../adapters/cloud-tools.js";
import { RuntimePluginSkillAssetLoader } from "../adapters/plugin-skills.js";
import { createMediaToolManifests } from "./builtins/media.js";

export const browser = defineExtension(browserExtension);

export interface AgentToolProviders {
  memory?: { backend: MemoryDocumentBackend; topics: readonly string[] };
  toolGrant: ToolGrant;
  delegation: AgentToolPort<DelegationToolContext>;
}

/** Turn-local execution identity; product authorization stays in the upper host. */
export interface HostPluginContext extends AgentPluginContext {
  turnId: string;
  sessionId: string;
}

export interface TurnPluginLoader {
  load(snapshot: ResolvedTurnPluginSnapshot, context: AgentPluginContext): Promise<ResolvedPluginSet>;
}

export interface PluginSkillAssetLoader {
  loadBody(skill: ResolvedPluginSkillContribution, context: HostPluginContext): Promise<string>;
}

function domainManifests(): AgentToolManifest[] {
  return createMediaToolManifests();
}

/** Runtime-owned assembly of core tools plus an already authorized Turn plugin snapshot. */
export class ToolCatalog {
  readonly #plugins: TurnPluginLoader;
  readonly #pluginSkills: PluginSkillAssetLoader;

  constructor(
    plugins: TurnPluginLoader = new PluginManager(),
    pluginSkills: PluginSkillAssetLoader = new RuntimePluginSkillAssetLoader(),
  ) {
    this.#plugins = plugins;
    this.#pluginSkills = pluginSkills;
  }

  async resolve(
    context: HostPluginContext,
    providers: AgentToolProviders,
    pluginSnapshot: ResolvedTurnPluginSnapshot,
    skillSource?: SkillSource | null,
    authorizationMode: AuthorizationMode = "ask-for-approval",
  ) {
    await using acquired = new AsyncDisposableStack();
    const cloudAdapters = await createCloudToolAdapters(authorizationMode);
    const pluginSet = await this.#plugins.load(pluginSnapshot, context);
    acquired.defer(pluginSet.dispose);
    const skills = [
      ...(skillSource?.skills ?? []),
      ...pluginSet.skills.map((skill) => ({
        id: `${skill.pluginId}/${skill.id}`,
        name: `${skill.pluginId}:${skill.name}`,
        description: skill.description,
        loadBody: skill.loadBody ?? (() => this.#pluginSkills.loadBody(skill, context)),
      })),
    ];
    const activeSkillName = skillSource?.activeSkillName;
    const portableTools = createPortableToolRegistry({
      memory: providers.memory,
      resources: acquired,
      delegation: providers.delegation,
      contextSchema: delegationToolContextSchema,
      webSearch: (input, options) => search(providers.toolGrant, input, options.abortSignal),
      skillSource: { activeSkillName, skills },
    });
    let activatedSkill = null;
    if (activeSkillName) {
      const skill = skills.find((entry) => entry.name === activeSkillName);
      if (!skill) throw new RequestError(`skill "${activeSkillName}" is unavailable in this turn`);
      const body = await skill.loadBody();
      if (!body.trim()) throw new RequestError(`skill "${activeSkillName}" has no content to load`);
      activatedSkill = { name: activeSkillName, body };
    }

    const catalog = buildAgentToolRouter(
      [...portableTools.manifests, ...domainManifests(), ...cloudAdapters.manifests],
      pluginSet.manifests,
    );
    const resources = acquired.move();
    return {
      ...catalog,
      activatedSkill,
      skills: portableTools.skills,
      extensionInstructions: pluginSet.instructions,
      environment: cloudAdapters.environment,
      executionEnvironment: cloudAdapters.executionEnvironment,
      runtimeSettings: cloudAdapters.runtimeSettings,
      activateAuthorizationMode: cloudAdapters.activateAuthorizationMode,
      permissionProfile: cloudAdapters.permissionProfile,
      dispose: () => resources.disposeAsync(),
    };
  }
}
