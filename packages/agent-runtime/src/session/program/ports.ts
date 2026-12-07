import type { ModelMessage, UIMessageChunk } from "ai";

import type { SessionModelContext } from "../../context/engine/context-engine.js";
import type { ExecutionEnvironment } from "../../context/environment.js";
import type { ExecutionHost, ExecutionPlane } from "../../execution/orchestrator.js";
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
      inputTokens: number,
    ): Promise<RuntimeModelRunResult>;
  }>;
}

/**
 * Physical lifecycle capabilities supplied by Cloud or Desktop. None of these
 * methods may append Session lifecycle facts; SessionProgram owns those writes.
 */
export interface SessionLifecycleHostPorts {
  readonly workspaceAttached?: boolean;
  /** The host's ordered stream has accepted every commit before this position. */
  publishedThrough?(position: number, signal?: AbortSignal): Promise<void>;
  /** Freeze the host-specific recovery boundary before an attached owner waits. */
  persistAttachedBoundary?(scope: SessionProgramScope): Promise<void>;
  /** Wait for the first committed line after this canonical position. */
  waitAfter?(position: number, signal?: AbortSignal): Promise<void>;
  /** Report that the shared Program has entered its attached wait. */
  attachedWaitStarted?(): void;
  bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecutionBinding>;
}

/** Internal, fully composed ports. Only createSessionRuntime may construct it. */
export interface SessionHostPorts extends SessionModelHostPorts, SessionLifecycleHostPorts {
  readonly executionPlane: ExecutionPlane;
  readonly executionHost: ExecutionHost;
}
