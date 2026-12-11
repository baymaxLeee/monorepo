import type { ModelMessage, ToolSet } from "ai";

import { ToolRegistryHost, type CallContext } from "../execution/host.js";
import type { RuntimeTurnAttemptOwnership } from "../execution/journal.js";
import type { OperationRegistry } from "../execution/operation-registry.js";
import { createExecutionPlane, type ExecutionPlane, type ExecutionPlaneSettings } from "../execution/orchestrator.js";
import type { AgentToolManifest } from "../tools/core/types.js";
import type { ReadExecPolicyRules } from "./agents/exec-policy-rules.js";
import type { StoredRuntimeSession } from "./journal-session.js";
import { reviewNetworkConnection } from "./network-approval.js";
import type { SessionLifecycleHostPorts, SessionModelHostPorts, SessionProgramScope } from "./program/ports.js";
import { createSessionProgram, type TurnProgramOutcome } from "./program/program.js";

export type SessionRuntimeFrozenSettings = ExecutionPlaneSettings;

export interface SessionRuntimeFrozenCatalog {
  readonly tools: ToolSet;
  readonly manifests: readonly AgentToolManifest[];
}

/**
 * Physical execution context only. Planning, approval, permits, Effect
 * transitions, normalization and recovery remain inside the shared Runtime.
 */
export interface SessionRuntimeExecutionHost {
  readonly operations: OperationRegistry;
  resolveContext(callId: string, scope: SessionProgramScope): Promise<CallContext>;
  executionOptions(input: {
    readonly callId: string;
    readonly messages: readonly ModelMessage[];
    readonly signal?: AbortSignal;
  }): Record<string, unknown>;
}

export type SessionRuntimeModelHost = SessionModelHostPorts;
export type SessionRuntimeLifecycleHost = SessionLifecycleHostPorts;

export interface CreateSessionRuntimeInput {
  readonly readExecPolicyRules?: ReadExecPolicyRules;
  readonly session: StoredRuntimeSession;
  readonly owner: RuntimeTurnAttemptOwnership;
  readonly frozenSettings: SessionRuntimeFrozenSettings;
  readonly frozenCatalog: SessionRuntimeFrozenCatalog;
  readonly modelHost: SessionRuntimeModelHost;
  readonly executionHost: SessionRuntimeExecutionHost;
  readonly lifecycleHost: SessionRuntimeLifecycleHost;
}

export interface SessionRuntimeHandle extends AsyncDisposable {
  run(signal?: AbortSignal): Promise<TurnProgramOutcome>;
}

class SessionRuntime implements SessionRuntimeHandle {
  constructor(
    private readonly program: ReturnType<typeof createSessionProgram>,
    private readonly executionPlane: ExecutionPlane,
  ) {}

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
 * SessionProgram, execution plane and operation-evidence adapter.
 */
export function createSessionRuntime(input: CreateSessionRuntimeInput): SessionRuntimeHandle {
  const executionPlane = createExecutionPlane(
    { ...input.frozenSettings, readExecPolicyRules: input.readExecPolicyRules },
    (permit, endpoint, signal, messages) =>
      reviewNetworkConnection(input.session, input.owner, permit, endpoint, signal, {
        messages,
        reviewer: input.frozenSettings.approvalReviewer,
      }),
  );
  const executionHost = new ToolRegistryHost({
    ...input.frozenCatalog,
    invocation: executionPlane.tools,
    operations: input.executionHost.operations,
    resolveContext: input.executionHost.resolveContext.bind(input.executionHost),
    executionOptions: input.executionHost.executionOptions.bind(input.executionHost),
  });
  const program = createSessionProgram(input.session, input.owner, {
    executionPlane,
    executionHost,
    modelTransport: input.modelHost.modelTransport.bind(input.modelHost),
    get workspaceAttached() {
      return input.lifecycleHost.workspaceAttached;
    },
    ...(input.lifecycleHost.persistAttachedBoundary
      ? { persistAttachedBoundary: input.lifecycleHost.persistAttachedBoundary.bind(input.lifecycleHost) }
      : {}),
    ...(input.lifecycleHost.waitAfter ? { waitAfter: input.lifecycleHost.waitAfter.bind(input.lifecycleHost) } : {}),
    ...(input.lifecycleHost.attachedWaitStarted
      ? { attachedWaitStarted: input.lifecycleHost.attachedWaitStarted.bind(input.lifecycleHost) }
      : {}),
    ...(input.lifecycleHost.publishedThrough
      ? { publishedThrough: input.lifecycleHost.publishedThrough.bind(input.lifecycleHost) }
      : {}),
    bindExecution: input.lifecycleHost.bindExecution.bind(input.lifecycleHost),
  });
  return new SessionRuntime(program, executionPlane);
}
