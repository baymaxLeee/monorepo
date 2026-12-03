import type { AuthorizationMode } from "../../execution/atomic/policy/authorization-mode.js";
import type { ResolvedTurnPluginSnapshot } from "../../plugins/types.js";

/** Durable inputs needed to re-enter the same Kernel after ownership changes. */
export interface PersistedTurnRecoverySnapshot {
  readonly schemaVersion: 1;
  readonly execution: {
    readonly operation: "delivery" | "interaction-response" | "regenerate";
    readonly reasoningEffort: string;
    readonly authorizationMode: AuthorizationMode;
    readonly pluginActivations: ResolvedTurnPluginSnapshot["plugins"][number]["activation"][];
    readonly skills: readonly unknown[];
    readonly generateTitle: boolean;
    readonly activeSkillName: string | null;
    readonly clientCapabilities?: Readonly<Record<string, unknown>>;
    readonly instructions: string | null;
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

export const RUNTIME_CONTEXT_PROJECTION_VERSION = "runtime-context-projection-v2";
