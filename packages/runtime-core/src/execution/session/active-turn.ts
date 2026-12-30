/**
 * Only the active physical owner can admit a step across a boundary.
 * The kernel drains deliveries and answers from the Session journal.
 */
import type { UIMessageChunk } from "ai";

import type { ReadExecPolicyRules } from "../../agent/exec-policy-rules.js";
import { resolveContextWindow } from "../../context/budget.js";
import { ContextEngine } from "../../context/engine/context-engine.js";
import type { ExecutionEnvironment } from "../../context/environment.js";
import { sessionModelHistoryDigest } from "../../harness/messages.js";
import { runTrackedPolicyReview } from "../../harness/session-machine/context-execution.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import { turnPublications } from "../../hosts/runtime/transcript.js";
import { SessionUIStream } from "../../hosts/runtime/ui-message-stream.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { ModelCatalog } from "../../tools/core/loadout.js";
import { OperationRegistry } from "../../tools/executed-tool-calls.js";
import type { ReviewInspection } from "../../tools/guardian/inspection.js";
import { createModelApprovalReviewer } from "../../tools/guardian/reviewer.js";
import { reviewNetworkConnection } from "../../tools/network-approval.js";
import { createExecutionPlane, type ExecutionPlaneSettings } from "../../tools/orchestrator.js";
import { ToolRegistryHost, type ToolRegistryHostInput } from "../../tools/registry.js";
import type { AgentToolRouter } from "../../tools/router.js";
import type { TurnServices } from "../../unified-exec/turn-services.js";
import { callPolicySettingsRevision, executionPolicyRevision } from "../contract.js";
import { prepareModelCall, prepareModelContext, type ModelProvider } from "../model-port/call/call.js";
import { permissionProfileIdForAuthorizationMode } from "../policy/authorization-mode.js";
import type { SessionCommitPublisher } from "../session-events/session-publisher.js";
import {
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  assertRecoveryBoundary,
  type ContextProjectionBinding,
} from "./checkpoint.js";
import type { StoredRuntimeSession } from "./session.js";
import type { SessionExecutionBinding, SessionHostPorts, SessionProgramScope } from "./turn-step-types.js";

export type SessionRuntimeFrozenSettings = Omit<
  ExecutionPlaneSettings,
  "turnServices" | "readExecPolicyRules" | "approvalReviewer"
>;
export type SessionRuntimeFrozenCatalog = Pick<
  AgentToolRouter,
  "tools" | "manifests" | "toolOrder" | "contextHints" | "catalogAt"
>;

/** Physical capabilities only. The actor owns their lifetime. */
export interface SessionRuntimeHost extends AsyncDisposable, ModelProvider {
  readonly frozenSettings: SessionRuntimeFrozenSettings;
  readonly frozenCatalog: SessionRuntimeFrozenCatalog;
  readonly expectedBoundary?: ContextProjectionBinding;
  readonly workspaceAttached: boolean;
  runReviewCommand: ReviewInspection["run"];
  workspaceDigest(): Promise<string> | string;
  environment(revision: number | undefined): Promise<ExecutionEnvironment> | ExecutionEnvironment;
  executionOptions: ToolRegistryHostInput["executionOptions"];
  saveBoundary(input: { modelRunId?: string; binding: ContextProjectionBinding }): Promise<void> | void;
  park(binding: ContextProjectionBinding): Promise<boolean>;
  attachedWaitStarted?(): void;
}

export class ActiveTurn implements SessionHostPorts {
  readonly contextEngine = new ContextEngine();
  readonly #catalog: ModelCatalog;
  readonly executionPlane;
  readonly executionHost;
  readonly waitAfter;
  readonly publishedThrough;

  constructor(
    private readonly session: StoredRuntimeSession,
    private readonly owner: RuntimeTurnAttemptOwnership,
    private readonly host: SessionRuntimeHost,
    private readonly signal: AbortSignal,
    services: TurnServices,
    private readonly commits: SessionCommitPublisher,
    private readonly publishChunk: (chunk: UIMessageChunk) => void,
    readExecPolicyRules?: ReadExecPolicyRules,
  ) {
    this.waitAfter = commits.waitAfter;
    this.publishedThrough = commits.publishedThrough;
    const approvalReviewer = createModelApprovalReviewer(
      () => host.currentModel.model,
      (request, invoke) => {
        const { modelId, settingsRevision } = host.currentModel;
        return runTrackedPolicyReview(session, owner, {
          request,
          modelId,
          settingsRevision,
          invoke,
          claim: (modelRunId) => this.#claim(modelRunId),
        });
      },
      async (request, deadline) => {
        const { view } = await session.load();
        const { modelId, settingsRevision } = host.currentModel;
        const catalog = await this.#catalog.project(view);
        const generation = await this.#boundary(view.position, view, catalog.digest);
        const context = prepareModelContext({
          provider: host,
          catalog,
          generation,
          signal: deadline,
          currentGeneration: () => this.#boundary(view.position),
        });
        return this.contextEngine.prepareReview(
          session.forTurnAttempt(owner.turnId, owner.attemptEpoch),
          view,
          request,
          { modelId, settingsRevision, context, claim: (id) => this.#claim(id, view.position) },
          deadline,
        );
      },
      {
        inputCapacity: () => resolveContextWindow(host.currentModel.limits).inputCapacity,
        run: (command, signal) => host.runReviewCommand(command, signal),
      },
      () => signal,
    );
    this.executionPlane = createExecutionPlane(
      { ...host.frozenSettings, approvalReviewer, turnServices: services, readExecPolicyRules },
      (permit, endpoint, signal) =>
        reviewNetworkConnection(session, owner, permit, endpoint, signal, { reviewer: approvalReviewer }),
    );
    this.#catalog = new ModelCatalog(host.frozenCatalog);
    this.executionHost = new ToolRegistryHost({
      publishChunk,
      catalog: this.#catalog,
      invocation: this.executionPlane.tools,
      operations: new OperationRegistry(session.sessionId, session.operationStore),
      messages: (scope, issuer, tools) =>
        this.contextEngine.messagesForTools(issuer, async () => {
          const before = scope.view.modelRuns[issuer]!.introducedAt;
          const { view } = await session.load(before);
          const signal = scope.signal ?? this.signal;
          return {
            view,
            position: scope.view.position,
            signal,
            context: {
              ...host.currentModel,
              tools,
              generation: await this.#boundary(before, view),
              loadCheckpoint: () => host.loadCheckpoint(),
              fileOptions: host.fileOptions(signal),
            },
          };
        }),
      executionOptions: (options) => host.executionOptions(options),
    });
  }

  async open() {
    const expected = this.host.expectedBoundary;
    const prefix = expected ? (await this.session.load(expected.historyRevision)).view : undefined;
    const binding = await this.#boundary(expected?.historyRevision, prefix);
    this.signal.throwIfAborted();
    if (expected) assertRecoveryBoundary(binding, expected);
    else await this.host.saveBoundary({ binding });
  }

  async #boundary(
    before?: number,
    view?: Readonly<SessionView>,
    catalogDigest?: string,
  ): Promise<ContextProjectionBinding> {
    const source = view ?? (await this.session.load()).view;
    const { instructions, remoteCompaction } = this.host.currentModel;
    const [toolCatalogDigest, workspaceDigest] = await Promise.all([
      catalogDigest ?? this.#catalog.project(source, before).then((projection) => projection.digest),
      this.host.workspaceDigest(),
    ]);
    return {
      historyRevision: source.position,
      historyDigest: sessionModelHistoryDigest(source),
      toolCatalogDigest,
      workspaceDigest,
      instructionDigest: canonicalDigest(instructions),
      compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
      remoteBinding: remoteCompaction?.binding ?? null,
    };
  }

  async #claim(modelRunId?: string, before?: number) {
    const { view } = await this.session.load();
    if (modelRunId && view.modelRuns[modelRunId]?.settingsRevision !== this.host.currentModel.settingsRevision)
      throw new Error("Recovery settings do not match the issuing ModelRun");
    const binding = await this.#boundary(before, view);
    this.signal.throwIfAborted();
    await this.host.saveBoundary({ modelRunId, binding });
  }

  get workspaceAttached() {
    return this.host.workspaceAttached;
  }

  async persistAttachedBoundary({ view }: SessionProgramScope) {
    const latest = Object.values(view.modelRuns)
      .filter((run) => "turnId" in run.owner && run.owner.turnId === this.owner.turnId)
      .sort((left, right) => right.introducedAt - left.introducedAt)[0];
    await this.#claim(latest?.modelRunId);
  }

  async park(position: number) {
    const binding = await this.#boundary();
    this.signal.throwIfAborted();
    return position === binding.historyRevision && this.commits.park(position, () => this.host.park(binding));
  }

  attachedWaitStarted() {
    this.host.attachedWaitStarted?.();
  }

  async bindExecution(turnId: string, view: Readonly<SessionView>, callId?: string): Promise<SessionExecutionBinding> {
    if (turnId !== this.owner.turnId) throw new Error("Physical attempt changed Turn identity");
    const revision = callId ? callPolicySettingsRevision(view, callId) : this.host.currentModel.settingsRevision;
    const [environment, catalogRevision, workspaceGeneration] = await Promise.all([
      this.host.environment(revision),
      callId
        ? view.calls[callId]!.catalogRevision
        : this.#catalog.project(view).then((projection) => projection.digest),
      this.host.workspaceDigest(),
    ]);
    const { authorizationMode } = environment.permissions;
    return {
      catalogRevision,
      policyRevision: executionPolicyRevision(this.host.frozenSettings, authorizationMode),
      sandboxProfile: permissionProfileIdForAuthorizationMode(authorizationMode),
      workspaceGeneration,
      authorizationMode,
      environment,
    };
  }

  async modelTransport(
    action: Parameters<SessionHostPorts["modelTransport"]>[0],
    scope: SessionProgramScope,
    pendingProviderCallIds: ReadonlySet<string>,
  ) {
    const signal = scope.signal ?? this.signal;
    const { view } = scope;
    const previous = action.type === "resume-model" ? view.modelRuns[action.modelRunId] : undefined;
    const stepNumber = action.type === "resume-model" ? previous?.ordinal : action.stepNumber;
    if (stepNumber === undefined) throw new Error("Cannot resume a missing ModelRun");
    const revision = previous?.settingsRevision ?? scope.currentSettingsRevision;
    const before = previous?.introducedAt ?? view.position;
    // The immutable tool projection is independent of provider preparation.
    // Instruction and permission bindings must use the newly prepared model.
    const [catalog] = await Promise.all([
      this.#catalog.project(view, before),
      this.host.currentModel.settingsRevision !== revision ? this.host.prepareModel(revision, signal) : undefined,
    ]);
    const current = this.host.currentModel;
    if (current.settingsRevision !== revision || (previous?.modelId && previous.modelId !== current.modelId))
      throw new Error("Provider does not match the captured ModelRun settings");
    await this.executionPlane.activateAuthorizationMode(current.authorizationMode);

    const generation = await this.#boundary(before, view, catalog.digest);
    signal.throwIfAborted();
    return prepareModelCall({
      contextHints: this.host.frozenCatalog.contextHints
        ?.map((hint) => hint(view, this.owner.turnId, before))
        .filter((value) => value !== undefined),
      publishedFiles: turnPublications(view, this.owner.turnId).map(({ data }) => data),
      sessionId: this.session.sessionId,
      turnId: this.owner.turnId,
      stepNumber,
      signal,
      publishChunk: this.publishChunk,
      provider: this.host,
      catalog,
      generation,
      pendingProviderCallIds,
      takenCallIds: Object.keys(view.calls),
      currentGeneration: () => this.#boundary(before),
      claim: async (modelRunId, phase) => {
        await this.#claim(modelRunId, before);
        if (phase === "start")
          this.publishChunk(
            SessionUIStream.settingsChunk({ ...current, revision: current.settingsRevision }, "current-step"),
          );
      },
    });
  }
}
