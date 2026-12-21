import {
  canonicalDigest,
  SessionRecovery,
  normalizePersistedTurnPluginSnapshot,
  type MemoryContext,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type TurnInstructionSnapshot,
} from "@repo/runtime-core";

import type { InferenceConfig } from "../../contracts/inference.generated";

export type LocalRecoveryOperation = "delivery" | "regenerate";
type RecoveryProvider = Pick<
  InferenceConfig,
  "providerId" | "model" | "contextWindow" | "maxOutputTokens" | "supportsImageInput" | "binding"
>;

export interface LocalRecoveryCapabilities {
  readonly memory: MemoryContext | null;
  readonly provider: RecoveryProvider;
  readonly plugins: PersistedTurnPluginSnapshot;
}

function contextSourceDigest(input: LocalRecoveryCapabilities) {
  return canonicalDigest({
    binding: input.provider.binding,
    memory: input.memory,
    plugins: normalizePersistedTurnPluginSnapshot(input.plugins).plugins,
  });
}

function providerBinding(provider: RecoveryProvider) {
  return {
    id: provider.providerId,
    model: provider.model,
    contextWindow: provider.contextWindow,
    maxOutputTokens: provider.maxOutputTokens,
    supportsImageInput: provider.supportsImageInput,
  } as const;
}

export function localRecoverySnapshot(
  operation: LocalRecoveryOperation,
  capabilities: LocalRecoveryCapabilities,
  instructions: TurnInstructionSnapshot | null = null,
): PersistedTurnRecoverySnapshot {
  return {
    execution: {
      operation,
      pluginActivations: capabilities.plugins.plugins.map(({ activation }) => structuredClone(activation)),
      contextSourceDigest: contextSourceDigest(capabilities),
      activeSkillName: null,
      instructions,
      providerBinding: providerBinding(capabilities.provider),
    },
  };
}

export function validateLocalRecoverySnapshot(
  snapshot: PersistedTurnRecoverySnapshot,
  capabilities: LocalRecoveryCapabilities,
): void {
  SessionRecovery.validateCapabilities(snapshot, {
    contextSourceDigest: contextSourceDigest(capabilities),
    providerBinding: providerBinding(capabilities.provider),
  });
}
