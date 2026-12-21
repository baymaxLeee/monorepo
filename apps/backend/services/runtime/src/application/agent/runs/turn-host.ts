import type { ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import type {
  TurnInstructionSnapshot,
  InstructionRecoveryBoundary,
  SessionView,
  ContextProjectionBinding,
  ContextCompactionEvent,
  ModelRetryEvent,
  SessionRuntimeHost,
  ProcessManager,
  AgentToolPort,
} from "@repo/runtime-core";

import type { ModelRunSettings } from "../../model-run-settings.js";
import type { DelegationToolContext } from "../tools/context.js";
import type { ModelSelection, RuntimeProviderCapability, TurnCapabilities } from "./capabilities.js";
import type { RunLeaseToken } from "./ports.js";

export interface CloudKernelHostInput {
  readonly initial: SessionView;
  readonly processes: ProcessManager;
  readonly lease: RunLeaseToken;
  readonly capabilities: TurnCapabilities;
  readonly capturedSettings: (settings: ModelRunSettings) => void;
  readonly initialSettings: ModelRunSettings;
  latestSettings(): ModelRunSettings;
  readonly pluginSnapshot: ResolvedTurnPluginSnapshot;
  readonly activeSkillName?: string | null;
  readonly delegation: AgentToolPort<DelegationToolContext>;

  readonly signal: AbortSignal;
  readonly emitModelRetry: (event: ModelRetryEvent) => void;
  readonly emitContextUsage?: (
    activeContextTokens: number,
    provider: RuntimeProviderCapability,
    compacted: boolean,
  ) => void;
  readonly emitContextCompaction?: (event: ContextCompactionEvent) => void;
  readonly expectedContextGeneration?: ContextProjectionBinding & InstructionRecoveryBoundary;
  persistModelRunBoundary(input: {
    readonly provider: RuntimeProviderCapability;
    readonly modelRunId?: string;
    readonly binding: ContextProjectionBinding;
    readonly instructions: TurnInstructionSnapshot;
  }): Promise<void>;
}

export interface TurnHost {
  open(input: CloudKernelHostInput): Promise<SessionRuntimeHost>;
  resolveProvider(
    sessionId: string,
    selected: ModelSelection,
    current: RuntimeProviderCapability,
    signal?: AbortSignal,
    userId?: string,
  ): Promise<RuntimeProviderCapability>;
  renew(sessionId: string, providerId: string, signal?: AbortSignal, userId?: string): Promise<TurnCapabilities>;
  authorizeTurn(
    resources: TurnCapabilities["resourceGrants"],
    token: RunLeaseToken,
    rootSessionId: string,
  ): ResolvedTurnPluginSnapshot;
  authorizeApp(
    resources: TurnCapabilities["resourceGrants"],
    sessionId: string,
    requestId: string,
  ): ResolvedTurnPluginSnapshot;
  logger: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
    error(fields: Record<string, unknown>, message: string): void;
  };
}
