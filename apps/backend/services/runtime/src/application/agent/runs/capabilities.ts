import { type MemoryDatum, type ResolvedTurnPluginSnapshot, type SkillFileResource } from "@repo/agent-runtime";

import type { LanguageProviderSnapshot } from "#runtime/provider-model";

import type { MediaCapabilities } from "../../../infrastructure/provider/capability.js";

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
  media: MediaCapabilities;
  plugins: ResolvedTurnPluginSnapshot;
  skills: readonly FrozenSkillSnapshot[];
  memories: readonly MemoryDatum[];
  client?: {
    uiAgent?: "ui-sdk";
  };
}
