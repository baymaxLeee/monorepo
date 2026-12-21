import {
  PluginManager,
  type AgentPluginContext,
  type ResolvedPluginSet,
  type ResolvedTurnPluginSnapshot,
  type SkillSource,
} from "@repo/agent-plugins";
import { createProductTools, type MemoryDocumentBackend } from "@repo/agent-product";
import type { AgentToolManifest, AuthorizationMode, AgentToolPort } from "@repo/runtime-core";

import { delegationToolContextSchema, type DelegationToolContext } from "../../../application/agent/tools/context.js";
import type { ToolGrant } from "../../../application/capability.js";
import { RequestError } from "../../../application/errors.js";
import { search } from "../../clients/tools.js";
import { createCloudToolAdapters } from "../adapters/cloud-tools.js";
import { createMediaToolManifests } from "./builtins/media.js";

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

function domainManifests(): AgentToolManifest[] {
  return createMediaToolManifests();
}

/** Runtime-owned assembly of core tools plus an already authorized Turn plugin snapshot. */
export class ToolCatalog {
  readonly #plugins: TurnPluginLoader;

  constructor(plugins: TurnPluginLoader = new PluginManager()) {
    this.#plugins = plugins;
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
    const pluginSet = await this.#plugins.load(pluginSnapshot, {
      ...context,
      skillSource,
    });
    acquired.defer(pluginSet.dispose);
    const activeSkillName = skillSource?.activeSkillName;
    const product = createProductTools({
      memory: providers.memory,
      resources: acquired,
      delegation: providers.delegation,
      contextSchema: delegationToolContextSchema,
      webSearch: (input, options) => search(providers.toolGrant, input, options.abortSignal),
      plugins: pluginSet,
    });
    let activatedSkill = null;
    if (activeSkillName) {
      const skill = pluginSet.selectedSkill;
      if (!skill) throw new RequestError(`skill "${activeSkillName}" is unavailable in this turn`);
      const body = await skill.loadBody();
      if (!body.trim()) throw new RequestError(`skill "${activeSkillName}" has no content to load`);
      activatedSkill = { name: activeSkillName, body };
    }

    const catalog = product.buildRouter([...domainManifests(), ...cloudAdapters.manifests]);
    const resources = acquired.move();
    return {
      ...catalog,
      activatedSkill,
      skills: product.skills,
      extensionInstructions: product.extensionInstructions,
      environment: cloudAdapters.environment,
      executionEnvironment: cloudAdapters.executionEnvironment,
      runtimeSettings: cloudAdapters.runtimeSettings,
      activateAuthorizationMode: cloudAdapters.activateAuthorizationMode,
      permissionProfile: cloudAdapters.permissionProfile,
      dispose: () => resources.disposeAsync(),
    };
  }
}
