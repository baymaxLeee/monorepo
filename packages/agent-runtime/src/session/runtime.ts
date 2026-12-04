import type { ModelMessage, ToolSet } from "ai";

import { CodexToolRegistryHost, type CodexCallContext } from "../execution/host.js";
import type { RuntimeTurnAttemptOwnership } from "../execution/journal.js";
import type { CodexOperationRegistry } from "../execution/operation-registry.js";
import {
  createCodexExecutionPlane,
  type CodexExecutionPlane,
  type CodexExecutionPlaneSettings,
} from "../execution/orchestrator.js";
import type { AgentToolManifest } from "../tools/core/types.js";
import type { StoredRuntimeSession } from "./journal-session.js";
import { reviewNetworkConnection } from "./network-approval.js";
import type { SessionLifecycleHostPorts, SessionModelHostPorts, SessionProgramScope } from "./program/ports.js";
import { createSessionProgram, type SessionProgramStep, type TurnProgramOutcome } from "./program/program.js";

export type SessionRuntimeFrozenSettings = CodexExecutionPlaneSettings;

export interface SessionRuntimeFrozenCatalog {
  readonly tools: ToolSet;
  readonly manifests: readonly AgentToolManifest[];
}

/**
 * Physical execution context only. Planning, approval, permits, Effect
 * transitions, normalization and recovery remain inside the shared Runtime.
 */
export interface SessionRuntimeExecutionHost {
  readonly operations: CodexOperationRegistry;
  resolveContext(callId: string, scope: SessionProgramScope): Promise<CodexCallContext>;
  executionOptions(input: {
    readonly callId: string;
    readonly messages: readonly ModelMessage[];
    readonly signal?: AbortSignal;
  }): Record<string, unknown>;
}

export type SessionRuntimeModelHost = SessionModelHostPorts;
export type SessionRuntimeLifecycleHost = SessionLifecycleHostPorts;

export interface CreateSessionRuntimeInput {
  readonly session: StoredRuntimeSession;
  readonly owner: RuntimeTurnAttemptOwnership;
  readonly frozenSettings: SessionRuntimeFrozenSettings;
  readonly frozenCatalog: SessionRuntimeFrozenCatalog;
  readonly modelHost: SessionRuntimeModelHost;
  readonly executionHost: SessionRuntimeExecutionHost;
  readonly lifecycleHost: SessionRuntimeLifecycleHost;
}

export interface SessionRuntimeHandle extends AsyncDisposable {
  next(signal?: AbortSignal): Promise<SessionProgramStep>;
  run(signal?: AbortSignal): Promise<TurnProgramOutcome>;
}

class SessionRuntime implements SessionRuntimeHandle {
  constructor(
    private readonly program: ReturnType<typeof createSessionProgram>,
    private readonly executionPlane: CodexExecutionPlane,
  ) {}

  next(signal?: AbortSignal) {
    return this.program.next(signal);
  }

  run(signal?: AbortSignal) {
    return this.program.run(signal);
  }

  async [Symbol.asyncDispose]() {
    await this.executionPlane.close();
  }
}

/**
 * The only public composition root for one durable Turn owner. Hosts provide
 * frozen capabilities and physical ports; this factory installs the sole
 * SessionProgram, Codex execution plane and operation-evidence adapter.
 */
export function createSessionRuntime(input: CreateSessionRuntimeInput): SessionRuntimeHandle {
  const executionPlane = createCodexExecutionPlane(input.frozenSettings, (permit, endpoint, signal) =>
    reviewNetworkConnection(input.session, input.owner, permit, endpoint, signal),
  );
  const executionHost = new CodexToolRegistryHost({
    ...input.frozenCatalog,
    invocation: executionPlane.tools,
    operations: input.executionHost.operations,
    resolveContext: input.executionHost.resolveContext.bind(input.executionHost),
    executionOptions: input.executionHost.executionOptions.bind(input.executionHost),
  });
  const program = createSessionProgram(input.session, input.owner, {
    executionPlane,
    executionHost,
    ...(input.modelHost.titleModel ? { titleModel: input.modelHost.titleModel } : {}),
    modelTransport: input.modelHost.modelTransport.bind(input.modelHost),
    workspaceAttached: input.lifecycleHost.workspaceAttached,
    ...(input.lifecycleHost.releaseWorkspaceForApproval
      ? { releaseWorkspaceForApproval: input.lifecycleHost.releaseWorkspaceForApproval.bind(input.lifecycleHost) }
      : {}),
    ...(input.lifecycleHost.waitWithDelegatedEnvironment
      ? { waitWithDelegatedEnvironment: input.lifecycleHost.waitWithDelegatedEnvironment.bind(input.lifecycleHost) }
      : {}),
    bindExecution: input.lifecycleHost.bindExecution.bind(input.lifecycleHost),
  });
  return new SessionRuntime(program, executionPlane);
}
