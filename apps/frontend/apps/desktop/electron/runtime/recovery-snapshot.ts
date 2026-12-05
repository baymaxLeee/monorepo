import { canonicalDigest, type PersistedTurnRecoverySnapshot } from "@repo/agent-runtime";

import type {
  LocalClientCapabilities,
  LocalPluginActivation,
  LocalSessionSnapshot,
} from "../../contracts/bridge.generated";
import type { InferenceConfig } from "../../contracts/inference.generated";
import type { LocalJournal } from "./journal";

type Settings = ReturnType<LocalJournal["settings"]>;

function contextSourceDigest(input: {
  readonly pluginActivations: readonly LocalPluginActivation[];
  readonly clientCapabilities?: LocalClientCapabilities;
}) {
  return canonicalDigest({
    pluginActivations: input.pluginActivations,
    clientCapabilities: input.clientCapabilities ?? null,
  });
}

export function desktopRecoverySnapshot(
  session: LocalSessionSnapshot,
  settings: Settings,
  operation: PersistedTurnRecoverySnapshot["execution"]["operation"],
  provider?: Pick<InferenceConfig, "providerId" | "model" | "contextWindow" | "maxOutputTokens">,
): PersistedTurnRecoverySnapshot {
  return {
    schemaVersion: 1,
    execution: {
      operation,
      reasoningEffort: settings.reasoningEffort ?? "none",
      authorizationMode: settings.authorizationMode,
      pluginActivations: structuredClone(session.pluginActivations),
      contextSourceDigest: contextSourceDigest(session),
      skills: [],
      activeSkillName: null,
      clientCapabilities: session.clientCapabilities?.uiAgent === "ui-sdk" ? { uiAgent: "ui-sdk" } : undefined,
      instructions: null,
      providerBinding: {
        id: provider?.providerId ?? settings.providerId,
        model: provider?.model ?? settings.model,
        contextWindow: provider?.contextWindow,
        maxOutputTokens: provider?.maxOutputTokens,
        supportsImageInput: true,
      },
    },
  };
}

export function restoreDesktopRecoverySnapshot(
  session: LocalSessionSnapshot,
  snapshot: PersistedTurnRecoverySnapshot,
): void {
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
  const digest = contextSourceDigest({ pluginActivations, clientCapabilities });
  if (digest !== snapshot.execution.contextSourceDigest) {
    throw new Error("Desktop recovery capability binding changed after admission");
  }
  session.pluginActivations = pluginActivations;
  session.clientCapabilities = clientCapabilities;
}
