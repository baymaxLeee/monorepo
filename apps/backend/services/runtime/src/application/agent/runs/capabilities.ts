import { type MemoryDatum, type ResolvedTurnPluginSnapshot, type SkillFileResource } from "@repo/runtime-core";

export interface LanguageProviderSnapshot {
  id: string;
  model: string;
  baseUrl: string;
  accessToken: string;
  contextWindow: number;
  maxOutputTokens: number;
}

import type { ToolGrant } from "../../capability.js";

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
  plugins: ResolvedTurnPluginSnapshot;
  skills: readonly FrozenSkillSnapshot[];
  memories: readonly MemoryDatum[];
  client?: {
    uiAgent?: "ui-sdk";
  };
}

export type ModelSelection = { providerId: string; model: string };

export function matchesModel(provider: Pick<RuntimeProviderCapability, "id" | "model">, selected: ModelSelection) {
  return provider.id === selected.providerId && provider.model === selected.model;
}
