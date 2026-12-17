import type { TurnInstructionSnapshot } from "../../context/instructions/types.js";
import type { PluginActivation } from "../../plugins/types.js";

/** Durable inputs needed to re-enter the same Kernel after ownership changes. */
export interface PersistedTurnRecoverySnapshot {
  readonly execution: {
    readonly operation: "delivery" | "regenerate";
    readonly pluginActivations: readonly (PluginActivation & { readonly origin?: "local" })[];
    /** Digest of the non-secret capability inputs used to rebuild instructions and the tool catalog. */
    readonly contextSourceDigest: string;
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

export const RUNTIME_CONTEXT_PROJECTION_VERSION = "runtime-context-projection-v8";

export interface ContextProjectionBinding {
  readonly historyRevision: number;
  readonly historyDigest: string;
  readonly instructionDigest: string;
  readonly toolCatalogDigest: string;
  readonly workspaceDigest: string;
  readonly compactorVersion: string;
  readonly remoteBinding: string | null;
}

export interface TurnRecoveryBoundary<Counter extends number | bigint> extends ContextProjectionBinding {
  readonly sessionId: string;
  readonly turnId: string;
  readonly attemptEpoch: Counter;
  readonly settingsRevision: Counter;
  readonly modelRunId: string | null;
  readonly snapshot: PersistedTurnRecoverySnapshot;
}

/** Admission can be recovered before the host has materialized its first
 * generation. Only the second arm is acceptable as a sampling boundary. */
export type TurnRecovery<Counter extends number | bigint> =
  | (Omit<TurnRecoveryBoundary<Counter>, keyof ContextProjectionBinding> & {
      readonly historyRevision: number;
      readonly provisional: true;
    })
  | (TurnRecoveryBoundary<Counter> & { readonly provisional?: never });

export type ExpectedContextGeneration = Pick<
  ContextProjectionBinding,
  "instructionDigest" | "toolCatalogDigest" | "workspaceDigest" | "compactorVersion" | "remoteBinding"
>;

export function assertContextGeneration(
  binding: ContextProjectionBinding,
  expected: ExpectedContextGeneration | undefined,
): void {
  if (
    expected &&
    (binding.instructionDigest !== expected.instructionDigest ||
      binding.toolCatalogDigest !== expected.toolCatalogDigest ||
      binding.workspaceDigest !== expected.workspaceDigest ||
      binding.compactorVersion !== expected.compactorVersion ||
      binding.remoteBinding !== expected.remoteBinding)
  ) {
    throw Object.assign(new Error("Turn recovery generation no longer matches its recovery boundary"), {
      code: "resume_generation_conflict",
    });
  }
}

export function assertRecoveryBoundary(binding: ContextProjectionBinding, expected?: ContextProjectionBinding) {
  if (
    expected &&
    (binding.historyRevision !== expected.historyRevision || binding.historyDigest !== expected.historyDigest)
  ) {
    throw Object.assign(new Error("Turn recovery history does not match its committed prefix"), {
      code: "resume_generation_conflict",
    });
  }
  assertContextGeneration(binding, expected);
}
