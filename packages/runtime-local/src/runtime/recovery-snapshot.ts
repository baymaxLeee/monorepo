import {
  canonicalDigest,
  SessionRecovery,
  normalizePersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type TurnInstructionSnapshot,
} from "@repo/runtime-core";

import type {
  LocalClientCapabilities,
  LocalPluginActivation,
  LocalSessionSnapshot,
} from "../../contracts/bridge.generated";
import type { InferenceConfig } from "../../contracts/inference.generated";

export type LocalRecoveryOperation = "delivery" | "regenerate";
type RecoveryProvider = Pick<
  InferenceConfig,
  "providerId" | "model" | "contextWindow" | "maxOutputTokens" | "instructions" | "supportsImageInput" | "binding"
>;

export interface LocalRecoveryCapabilities {
  readonly provider: RecoveryProvider;
  readonly plugins: PersistedTurnPluginSnapshot;
}

function contextSourceDigest(input: {
  readonly plugins: PersistedTurnPluginSnapshot;
  readonly provider: RecoveryProvider;
  readonly clientCapabilities?: LocalClientCapabilities;
}) {
  return canonicalDigest({
    clientCapabilities: input.clientCapabilities ?? null,
    instructions: input.provider.instructions,
    binding: input.provider.binding,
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
  session: LocalSessionSnapshot,
  operation: LocalRecoveryOperation,
  capabilities: LocalRecoveryCapabilities,
  instructions: TurnInstructionSnapshot | null = null,
): PersistedTurnRecoverySnapshot {
  return {
    execution: {
      operation,
      pluginActivations: structuredClone(session.pluginActivations),
      contextSourceDigest: contextSourceDigest({
        clientCapabilities: session.clientCapabilities,
        ...capabilities,
      }),
      activeSkillName: null,
      clientCapabilities: session.clientCapabilities?.uiAgent === "ui-sdk" ? { uiAgent: "ui-sdk" } : undefined,
      instructions,
      providerBinding: providerBinding(capabilities.provider),
    },
  };
}

export function restoreLocalRecoverySnapshot(
  session: LocalSessionSnapshot,
  snapshot: PersistedTurnRecoverySnapshot,
): LocalRecoveryOperation {
  const pluginActivations: LocalPluginActivation[] = snapshot.execution.pluginActivations.map((activation) => {
    if (activation.origin !== undefined && activation.origin !== "local") {
      throw new Error("Local recovery contains an invalid plugin origin");
    }
    return {
      pluginId: activation.pluginId,
      ...(activation.origin ? { origin: activation.origin } : {}),
      ...(activation.bindings ? { bindings: structuredClone(activation.bindings) } : {}),
    };
  });
  const capabilities = snapshot.execution.clientCapabilities;
  if (capabilities?.uiAgent !== undefined && capabilities.uiAgent !== "ui-sdk") {
    throw new Error("Local recovery contains an invalid client capability");
  }
  const clientCapabilities: LocalClientCapabilities = capabilities?.uiAgent === "ui-sdk" ? { uiAgent: "ui-sdk" } : {};
  session.pluginActivations = pluginActivations;
  session.clientCapabilities = clientCapabilities;
  return snapshot.execution.operation;
}

export function validateLocalRecoverySnapshot(
  session: LocalSessionSnapshot,
  snapshot: PersistedTurnRecoverySnapshot,
  capabilities: LocalRecoveryCapabilities,
): void {
  SessionRecovery.validateCapabilities(snapshot, {
    contextSourceDigest: contextSourceDigest({ clientCapabilities: session.clientCapabilities, ...capabilities }),
    providerBinding: providerBinding(capabilities.provider),
  });
}
