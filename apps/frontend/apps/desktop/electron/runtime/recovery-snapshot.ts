import {
  canonicalDigest,
  normalizePersistedTurnPluginSnapshot,
  type PersistedTurnPluginSnapshot,
  type PersistedTurnRecoverySnapshot,
  type TurnInstructionSnapshot,
} from "@repo/agent-runtime";

import type {
  LocalClientCapabilities,
  LocalPluginActivation,
  LocalSessionSnapshot,
} from "../../contracts/bridge.generated";
import type { InferenceConfig } from "../../contracts/inference.generated";
import type { LocalJournal } from "./journal";

type Settings = ReturnType<LocalJournal["settings"]>;
export type DesktopRecoveryOperation = "delivery" | "regenerate";
type RecoveryProvider = Pick<
  InferenceConfig,
  "providerId" | "model" | "contextWindow" | "maxOutputTokens" | "instructions"
>;

export interface DesktopRecoveryCapabilities {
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
    plugins: normalizePersistedTurnPluginSnapshot(input.plugins).plugins,
  });
}

function providerBinding(provider: RecoveryProvider) {
  return {
    id: provider.providerId,
    model: provider.model,
    contextWindow: provider.contextWindow,
    maxOutputTokens: provider.maxOutputTokens,
    supportsImageInput: true,
  } as const;
}

export function desktopRecoverySnapshot(
  session: LocalSessionSnapshot,
  settings: Settings,
  operation: DesktopRecoveryOperation,
  capabilities: DesktopRecoveryCapabilities,
  instructions: TurnInstructionSnapshot | null = null,
): PersistedTurnRecoverySnapshot {
  return {
    schemaVersion: 1,
    execution: {
      operation,
      reasoningEffort: settings.reasoningEffort ?? "none",
      authorizationMode: settings.authorizationMode,
      pluginActivations: structuredClone(session.pluginActivations),
      contextSourceDigest: contextSourceDigest({
        clientCapabilities: session.clientCapabilities,
        ...capabilities,
      }),
      skills: [],
      activeSkillName: null,
      clientCapabilities: session.clientCapabilities?.uiAgent === "ui-sdk" ? { uiAgent: "ui-sdk" } : undefined,
      instructions,
      providerBinding: providerBinding(capabilities.provider),
    },
  };
}

export function restoreDesktopRecoverySnapshot(
  session: LocalSessionSnapshot,
  snapshot: PersistedTurnRecoverySnapshot,
): DesktopRecoveryOperation {
  if (snapshot.execution.operation === "interaction-response") {
    throw new Error("Desktop recovery cannot resume an Interaction response attempt");
  }
  const pluginActivations: LocalPluginActivation[] = snapshot.execution.pluginActivations.map((activation) => {
    if (activation.origin !== undefined && activation.origin !== "local") {
      throw new Error("Desktop recovery contains an invalid plugin origin");
    }
    return {
      pluginId: activation.pluginId,
      ...(activation.origin ? { origin: activation.origin } : {}),
      ...(activation.bindings ? { bindings: structuredClone(activation.bindings) } : {}),
    };
  });
  const capabilities = snapshot.execution.clientCapabilities;
  if (capabilities?.uiAgent !== undefined && capabilities.uiAgent !== "ui-sdk") {
    throw new Error("Desktop recovery contains an invalid client capability");
  }
  const clientCapabilities: LocalClientCapabilities = capabilities?.uiAgent === "ui-sdk" ? { uiAgent: "ui-sdk" } : {};
  session.pluginActivations = pluginActivations;
  session.clientCapabilities = clientCapabilities;
  return snapshot.execution.operation;
}

export function validateDesktopRecoverySnapshot(
  session: LocalSessionSnapshot,
  snapshot: PersistedTurnRecoverySnapshot,
  capabilities: DesktopRecoveryCapabilities,
): void {
  const digest = contextSourceDigest({
    clientCapabilities: session.clientCapabilities,
    ...capabilities,
  });
  if (digest !== snapshot.execution.contextSourceDigest) {
    throw new Error("Desktop recovery context capabilities changed after admission");
  }
  if (canonicalDigest(providerBinding(capabilities.provider)) !== canonicalDigest(snapshot.execution.providerBinding)) {
    throw new Error("Desktop recovery provider binding changed after admission");
  }
}
