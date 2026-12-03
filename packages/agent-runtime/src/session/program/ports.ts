import type { ModelMessage } from "ai";

import type { RuntimeTokenUsage } from "../../context/usage.js";
import type { ExecutionPermit, ExecutionPolicyDecision } from "../../execution/atomic/permit.js";
import type { EffectRow, SessionView } from "../../protocol/session-projection/tables.js";
import type {
  RuntimeCallExecutionInput,
  RuntimeCallExecutionSettlement,
  RuntimeModelRunResult,
  SessionExecution,
} from "../execution.js";
import type { SessionAction } from "./decision.js";
import type { SessionModelContext } from "./model-context.js";

export interface SessionProgramScope {
  readonly action: SessionAction;
  readonly signal?: AbortSignal;
  readonly view: Readonly<SessionView>;
}

export interface SessionExecutionBinding {
  readonly execution: SessionExecution;
}

export interface SessionCallPlan {
  readonly execution: RuntimeCallExecutionInput;
  readonly decision: ExecutionPolicyDecision;
  readonly effectInput: unknown;
  readonly concurrency: "shared" | "exclusive";
  execute(permit: ExecutionPermit, signal?: AbortSignal): Promise<RuntimeCallExecutionSettlement>;
}

/**
 * Physical capabilities supplied by Cloud or Desktop. None of these methods
 * may append Session lifecycle facts; the SessionProgram owns those writes.
 */
export interface SessionHostPorts {
  readonly titleModel?: {
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(): Promise<{ title: string; usage: RuntimeTokenUsage }>;
    publish(title: string): void;
  };
  readonly workspaceAttached?: boolean;
  /** Publish edits and release an attempt-scoped workspace before freezing an approval. */
  releaseWorkspaceForApproval?(): Promise<void>;
  /** Keep a lent physical environment attached until the next committed Session change. */
  waitWithDelegatedEnvironment?(scope: SessionProgramScope): Promise<void>;
  bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecutionBinding>;
  modelTransport(
    action: Extract<SessionAction, { readonly type: "invoke-model" | "continue-model" | "resume-model" }>,
    scope: SessionProgramScope,
  ): Promise<{
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    readonly context: SessionModelContext;
    invoke(messages: ModelMessage[], signal: AbortSignal, onOutput: () => void): Promise<RuntimeModelRunResult>;
  }>;
  planCall(callId: string, scope: SessionProgramScope): Promise<SessionCallPlan>;
  reconcileEffect(effect: EffectRow, scope: SessionProgramScope): Promise<RuntimeCallExecutionSettlement>;
}
