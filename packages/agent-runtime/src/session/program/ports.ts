import type { ModelMessage, UIMessageChunk } from "ai";

import type { SessionModelContext } from "../../context/engine/context-engine.js";
import type { ExecutionEnvironment } from "../../context/environment.js";
import type { RuntimeTokenUsage } from "../../context/usage.js";
import type { CodexExecutionHost, CodexExecutionPlane } from "../../execution/orchestrator.js";
import type { AuthorizationMode } from "../../execution/policy/authorization-mode.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { RuntimeModelRunResult } from "../execution.js";
import type { SessionAction } from "./decision.js";

export interface SessionProgramScope {
  readonly action: SessionAction;
  readonly signal?: AbortSignal;
  readonly view: Readonly<SessionView>;
}

export interface SessionExecutionBinding {
  readonly catalogRevision: string;
  readonly policyRevision: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly authorizationMode: AuthorizationMode;
  readonly environment: ExecutionEnvironment;
}

/**
 * Model capabilities supplied by Cloud or Desktop. The model host does not
 * own Session progression or local tool execution.
 */
export interface SessionModelHostPorts {
  readonly titleModel?: {
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(): Promise<{ title: string; usage: RuntimeTokenUsage }>;
    publish(title: string): void;
  };
  modelTransport(
    action: Extract<SessionAction, { readonly type: "invoke-model" | "continue-model" | "resume-model" }>,
    scope: SessionProgramScope,
  ): Promise<{
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    readonly context: SessionModelContext;
    invoke(
      messages: ModelMessage[],
      signal: AbortSignal,
      onOutput: (chunk: UIMessageChunk) => void,
    ): Promise<RuntimeModelRunResult>;
  }>;
}

/**
 * Physical lifecycle capabilities supplied by Cloud or Desktop. None of these
 * methods may append Session lifecycle facts; SessionProgram owns those writes.
 */
export interface SessionLifecycleHostPorts {
  readonly workspaceAttached?: boolean;
  /** Publish edits and release an attempt-scoped workspace before freezing an approval. */
  releaseWorkspaceForApproval?(): Promise<void>;
  /** Keep a lent physical environment attached until the next committed Session change. */
  waitWithDelegatedEnvironment?(scope: SessionProgramScope): Promise<void>;
  bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecutionBinding>;
}

/** Internal, fully composed ports. Only createSessionRuntime may construct it. */
export interface SessionHostPorts extends SessionModelHostPorts, SessionLifecycleHostPorts {
  readonly executionPlane: CodexExecutionPlane;
  readonly executionHost: CodexExecutionHost;
}
