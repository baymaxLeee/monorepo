import type { TurnInstructionSnapshot } from "../../context/instructions/plan.js";
import type { AuthorizationMode } from "../../execution/policy/authorization-mode.js";
import type { PluginActivation } from "../../plugins/types.js";

/** Durable inputs needed to re-enter the same Kernel after ownership changes. */
export interface PersistedTurnRecoverySnapshot {
  readonly schemaVersion: 1;
  readonly execution: {
    readonly operation: "delivery" | "interaction-response" | "regenerate";
    readonly reasoningEffort: string;
    readonly authorizationMode: AuthorizationMode;
    readonly pluginActivations: readonly (PluginActivation & { readonly origin?: "local" })[];
    /** Digest of the non-secret capability inputs used to rebuild instructions and the tool catalog. */
    readonly contextSourceDigest: string;
    readonly skills: readonly unknown[];
    readonly activeSkillName: string | null;
    readonly clientCapabilities?: Readonly<Record<string, unknown>>;
    readonly instructions: TurnInstructionSnapshot | null;
    readonly providerBinding: {
      readonly id: string;
      readonly model: string;
      readonly baseUrl?: string;
      readonly contextWindow?: number;
      readonly maxOutputTokens?: number;
      readonly supportsImageInput: boolean;
      readonly providerKind?: string;
    };
  };
}

export const RUNTIME_CONTEXT_PROJECTION_VERSION = "runtime-context-projection-v4";
