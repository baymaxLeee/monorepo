import type { SkillFileResource } from "@repo/agent-plugins";
import type { MemoryContext } from "@repo/agent-product";

import type { ResourceGrants, ToolGrant } from "../../capability.js";

export interface LanguageProviderSnapshot {
  id: string;
  model: string;
  baseUrl: string;
  accessToken: string;
  contextWindow: number;
  maxOutputTokens: number;
}

export interface RuntimeProviderCapability extends LanguageProviderSnapshot {
  supportsImageInput: boolean;
  providerKind?: string;
}

export interface FrozenSkillSnapshot {
  id: string;
  name: string;
  description: string;
  body: string;
  files: Readonly<Record<string, SkillFileResource>>;
}

export interface TurnCapabilities {
  provider: RuntimeProviderCapability;
  toolGrant: ToolGrant;
  resourceGrants: ResourceGrants;
  skills: readonly FrozenSkillSnapshot[];
  memory: MemoryContext | null;
}

export type ModelSelection = { providerId: string; model: string };

export function matchesModel(provider: Pick<RuntimeProviderCapability, "id" | "model">, selected: ModelSelection) {
  return provider.id === selected.providerId && provider.model === selected.model;
}
