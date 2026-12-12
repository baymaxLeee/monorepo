import type { ModelMessage, UIMessageChunk } from "ai";

import type { ContextEngine, SessionModelContext } from "../../context/engine/context-engine.js";
import type { ExecutionEnvironment } from "../../context/environment.js";
import type { RuntimeModelRunResult } from "../../harness/session-machine/runs.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { ExecutionHost, ExecutionPlane } from "../../tools/orchestrator.js";
import type { SessionAction } from "../core/kernel-host.js";
import type { AuthorizationMode } from "../policy/authorization-mode.js";

export interface SessionProgramScope {
  readonly action: SessionAction;
  readonly currentSettingsRevision: number;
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
    pendingProviderCallIds: ReadonlySet<string>,
  ): Promise<{
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string, phase: "start" | "reproject" | "compaction"): Promise<void>;
    readonly context: SessionModelContext;
    invoke(
      messages: ModelMessage[],
      signal: AbortSignal,
      onOutput: (chunk: UIMessageChunk) => void,
      inputTokens: number,
      trailingUserNote?: string,
    ): Promise<RuntimeModelRunResult>;
  }>;
}

/**
 * Physical lifecycle capabilities supplied by Cloud or Desktop. None of these
 * methods may append Session lifecycle facts; the shared session machine owns those writes.
 */
export interface SessionLifecycleHostPorts {
  readonly workspaceAttached: boolean;
  persistAttachedBoundary(scope: SessionProgramScope): Promise<void>;
  /** Commit a detached wait only if the observed journal prefix is current. */
  park(position: number): Promise<boolean>;
  /** Report that the shared Program has entered its attached wait. */
  attachedWaitStarted?(): void;
  bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecutionBinding>;
}

/** Internal, fully composed ports. Only createSessionRuntime may construct it. */
export interface SessionHostPorts extends SessionModelHostPorts, SessionLifecycleHostPorts {
  publishedThrough(position: number, signal?: AbortSignal): Promise<void>;
  waitAfter(position: number, signal?: AbortSignal): Promise<void>;
  readonly contextEngine: ContextEngine;
  readonly executionPlane: ExecutionPlane;
  readonly executionHost: ExecutionHost;
}
