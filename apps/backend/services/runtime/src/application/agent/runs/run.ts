import {
  canonicalDigest,
  TurnAbortError,
  RuntimeTurnAttemptOwnershipConflictError,
  SessionUIStream,
  SessionRecovery,
  AgentTreeController,
  normalizePersistedTurnPluginSnapshot,
  createSessionRuntime,
  resolveContextWindow,
  resolveTurnPluginSnapshot,
  type AuthorizationMode,
  type Principal,
  type ResponseValue,
  type SessionContextSnapshot,
  type PersistedTurnRecoverySnapshot,
  RUNTIME_CONTEXT_PROJECTION_VERSION,
} from "@repo/agent-runtime";
import { createUIMessageStream, type UIMessage, validateUIMessages } from "ai";

import { type ReasoningEffort } from "#runtime/provider-model";

import { getServerSettings } from "../../../config/server.js";
import {
  attachPlatformMcpCredential,
  bindTurnPluginGrants,
} from "../../../infrastructure/clients/plugin-capabilities.js";
import {
  matchesModel,
  renewTurnCapabilities,
  resolveStepProvider,
} from "../../../infrastructure/clients/step-provider.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { ConflictError, NotFoundError, RequestError } from "../../errors.js";
import { publishModelRunSettings, trackModelRunSettings } from "../../model-run-settings.js";
import { quotaFailureMessage } from "../../quota-errors.js";
import {
  getSessionRecord,
  openDelegatedSession,
  deleteSession,
  findStoredChild,
  readForkHistory,
  runtimeSession,
  submitSessionInteractionResponse,
} from "../../session-runtime.js";
import { chatDataSchemas, chatMessageMetadataSchema } from "../chat-ui-schema.js";
import {
  activatedSkillNameFromParts,
  authorizedUserFilePart,
  sessionFileIdFromUrl,
  sessionFileUrl,
} from "../context/file-parts.js";
import { loadInstructionContext } from "../context/instruction-loader.js";
import {
  activeRunStreamResponse,
  detachedActiveRunResponse,
  duplicateActiveRunResponse,
  registerActiveRunStream,
  releaseActiveRunStream,
  resumeActiveRunStream,
} from "../streams/live.js";
import type { ToolCatalog } from "../tools/catalog.js";
import type { DelegationToolContext } from "../tools/context.js";
import type { RuntimeProviderCapability, TurnCapabilities } from "./capabilities.js";
import { CloudKernelHost } from "./cloud-kernel-host.js";
import { delegationRootSessionId, listDelegatedTaskWork, delegatedParent } from "./delegation.js";
import { abortRun, cancelRun, registerRunController, releaseRun } from "./lease.js";
import { assertRunLease, type RunLeaseToken } from "./ownership.js";
import {
  listPendingSessions,
  currentModelRunSettings,
  bootCloudTurn,
  claimCloudTurnRecovery,
  settleInterruptedTurnRecovery,
  claimSessionTurn,
  getAgentRunById,
  latestTurnRecoveryBoundary,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  type AgentRunOperation,
  type ClaimedSessionTurn,
  type CloudRecoveryClaim,
  type TurnRecoveryBoundary,
  settleSessionTurnAttempt,
} from "./physical.js";

export interface RunAgentInput {
  /** Frozen upper-host capabilities for exactly this admitted Turn. */
  capabilities: TurnCapabilities;
  trigger: "submit-message" | "regenerate-message";
  messageId?: string;
  expectedRevision: number;
  requestId: string;
}

function cloudRecoverySnapshot(input: {
  readonly operation: Exclude<AgentRunOperation, "recovery">;
  readonly capabilities: TurnCapabilities;
  readonly activeSkillName: string | null;
}): PersistedTurnRecoverySnapshot {
  return {
    execution: {
      operation: input.operation === "regenerate-message" ? "regenerate" : "delivery",
      pluginActivations: input.capabilities.plugins.plugins.map(({ activation }) => activation),
      contextSourceDigest: cloudContextSourceDigest(input.capabilities),
      activeSkillName: input.activeSkillName,
      clientCapabilities: input.capabilities.client,
      instructions: null,
      providerBinding: providerResumeBinding(input.capabilities.provider),
    },
  };
}

export function cloudContextSourceDigest(capabilities: TurnCapabilities): string {
  const pluginProjection = normalizePersistedTurnPluginSnapshot(capabilities.plugins).plugins;
  return canonicalDigest({
    client: capabilities.client ?? null,
    memories: capabilities.memories,
    plugins: pluginProjection,
    skills: capabilities.skills,
    media: capabilities.media.providers.map((provider) => ({
      id: provider.id,
      model: provider.model,
      baseUrl: provider.baseUrl,
      contextWindow: provider.contextWindow,
      maxOutputTokens: provider.maxOutputTokens,
      pricing: provider.pricing,
      providerKind: provider.providerKind,
      isDefault: provider.isDefault,
    })),
  });
}

type AnyUIMessage = UIMessage<unknown, any, any>;

export interface InteractionResponseRunDependencies {
  submit: typeof submitSessionInteractionResponse;
  wake(sessionId: string, tools: ToolCatalog): Promise<void>;
}

const interactionResponseRunDefaults: InteractionResponseRunDependencies = {
  submit: submitSessionInteractionResponse,
  wake: wakeCloudSession,
};

export async function createInteractionResponse(
  sessionId: string,
  command: {
    interactionId: string;
    subjectRevision: number;
    idempotencyKey: string;
    value?: ResponseValue;
  },
  responder: { principal: Principal; channel: string },
  toolCatalog: ToolCatalog,
  deps: InteractionResponseRunDependencies = interactionResponseRunDefaults,
) {
  const { wake, ...result } = await deps.submit(sessionId, command, responder);
  // Once committed, the journal is authoritative even if this process exits.
  // The same fenced path also handles the orphan scan and regular wakes.
  if (wake)
    await deps
      .wake(sessionId, toolCatalog)
      .catch((error) => logger.error({ err: error, sessionId }, "Session wake after response failed"));
  return result;
}

export async function wakeCloudSession(sessionId: string, toolCatalog: ToolCatalog, inherited?: TurnCapabilities) {
  const boot = await bootCloudTurn(
    sessionId,
    async (session) => {
      const capabilities = await authorize(session);
      const snapshot = cloudRecoverySnapshot({
        operation: "submit-message",
        capabilities,
        activeSkillName: null,
      });
      return { capabilities, snapshot };
    },
    (turnId) => wakeSessionTurn(turnId, toolCatalog),
  );
  if (boot) await launchAdmittedTurn(boot.claim, boot.prepared.capabilities, toolCatalog);

  async function authorize(selected: Parameters<typeof matchesModel>[1]) {
    if (inherited && matchesModel(inherited.provider, selected)) return inherited;
    const parent = await delegatedParent(sessionId);
    const source = parent?.sessionId ?? sessionId;
    const turnId = (await runtimeSession(source).load()).view.session.latestTurnId;
    if (!turnId) throw new Error("Queued Turn has no capability source");
    const boundary = await latestTurnRecoveryBoundary(source, turnId);
    const renewed = await renewTurnCapabilities(
      await delegationRootSessionId(sessionId),
      selected.providerId,
      boundary.snapshot.execution.pluginActivations,
    );
    if (!matchesModel(renewed.provider, selected)) throw new Error("Queued provider differs from Session settings");
    return inherited ? { ...renewed, client: inherited.client } : renewed;
  }
}

const agentTrees = new WeakMap<ToolCatalog, AgentTreeController<DelegationToolContext>>();

function cloudAgentTree(toolCatalog: ToolCatalog) {
  const existing = agentTrees.get(toolCatalog);
  if (existing) return existing;
  const controller = new AgentTreeController<DelegationToolContext>({
    open: runtimeSession,
    parentOf: delegatedParent,
    openChild: openDelegatedSession,
    readForkHistory,
    wake: (id) => wakeCloudSession(id, toolCatalog),
    findChild: findStoredChild,
    cancelTurn: async (id, turnId) => {
      await cancelRun(id, turnId);
    },
    onError: (error, work) => logger.error({ err: error, ...work }, "agent tree reconciliation failed"),
  });
  agentTrees.set(toolCatalog, controller);
  return controller;
}

function scheduleDelegatedTask(parentSessionId: string, taskId: string, toolCatalog: ToolCatalog) {
  cloudAgentTree(toolCatalog).schedule(parentSessionId, taskId);
}

export async function reconcileDelegatedTasks(
  toolCatalog: ToolCatalog,
  deps: {
    list(): Promise<Array<{ parentSessionId: string; taskId: string }>>;
    schedule?(parentSessionId: string, taskId: string, toolCatalog: ToolCatalog): void;
  } = { list: listDelegatedTaskWork },
): Promise<void> {
  for (const task of await deps.list()) {
    (deps.schedule ?? scheduleDelegatedTask)(task.parentSessionId, task.taskId, toolCatalog);
  }
}

export async function wakePendingSessions(toolCatalog: ToolCatalog) {
  const sessions = await listPendingSessions();
  await Promise.all(
    sessions.map(({ id }) =>
      wakeCloudSession(id, toolCatalog).catch((error) =>
        logger.error({ err: error, sessionId: id }, "Session wake failed"),
      ),
    ),
  );
  await reconcileDelegatedTasks(toolCatalog);
}

export function startSessionReconciler(toolCatalog: ToolCatalog, intervalMs = 1_000): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    pending = wakePendingSessions(toolCatalog)
      .catch((error) => logger.error({ err: error }, "delegation reconciliation failed"))
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await cloudAgentTree(toolCatalog).close();
    await pending;
  };
}

function describeStreamError(error: unknown): string {
  if (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  ) {
    return "已取消。";
  }
  const quotaMessage = quotaFailureMessage(error);
  if (quotaMessage) return quotaMessage;
  return "模型调用失败，请稍后重试。";
}

function assertRunAccess(sessionId: string, run: { sessionId: string }): void {
  if (run.sessionId !== sessionId) {
    throw new NotFoundError("agent run not found");
  }
}

function textFromUiMessage(message: AnyUIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

function requestedOperation(
  input: Pick<RunAgentInput, "trigger" | "messageId">,
  latestMessage: AnyUIMessage,
): Exclude<AgentRunOperation, "recovery"> {
  if (input.trigger === "regenerate-message") {
    if (!input.messageId) throw new RequestError("regeneration requires a target message id");
    return "regenerate-message";
  }
  if (latestMessage.role === "assistant")
    throw new RequestError("interaction responses must use the Session interaction response endpoint");
  return input.messageId ? "edit-message" : "submit-message";
}

function assertUserSubmissionParts(message: AnyUIMessage): void {
  if (message.metadata !== undefined) {
    throw new RequestError("user messages cannot submit authoritative metadata");
  }
  for (const part of message.parts) {
    if (part.type !== "text" && part.type !== "file" && part.type !== "data-skill-activation") {
      throw new RequestError(`user messages cannot submit ${part.type} parts`);
    }
  }
}

export async function createAgentRunResponse(
  sessionId: string,
  uiMessagesInput: unknown[],
  input: RunAgentInput & Pick<Parameters<typeof claimSessionTurn>[0], "principal" | "source">,
  toolCatalog: ToolCatalog,
): Promise<Response> {
  if ((input.capabilities.provider.providerKind ?? "chat") !== "chat") {
    throw new RequestError("selected provider is not a chat model provider");
  }

  const session = await getSessionRecord(sessionId);
  const uiMessages = await validateUIMessages<AnyUIMessage>({
    messages: uiMessagesInput,
    metadataSchema: chatMessageMetadataSchema.optional(),
    dataSchemas: chatDataSchemas,
  });
  const latestMessage = uiMessages.at(-1);
  if (!latestMessage) {
    throw new RequestError("agent prompt is required");
  }
  if (latestMessage.role !== "user" && latestMessage.role !== "assistant") {
    throw new RequestError("the last chat message must be a user message or completed client tool call");
  }
  const operation = requestedOperation(input, latestMessage);
  if ((operation === "submit-message" || operation === "edit-message") && latestMessage.role !== "user") {
    throw new RequestError("this operation requires a user message");
  }
  const submittedUser = operation === "submit-message" || operation === "edit-message" ? latestMessage : null;
  if (submittedUser) {
    assertUserSubmissionParts(submittedUser);
    if (!submittedUser.id || submittedUser.id.length > 32)
      throw new RequestError("user message id must contain 1 to 32 characters");
    if (!textFromUiMessage(submittedUser) && !submittedUser.parts.some((part) => part.type === "file"))
      throw new RequestError("agent prompt is required");
    submittedUser.parts = await Promise.all(
      submittedUser.parts.map((part) => (part.type === "file" ? authorizedUserFilePart(session.id, part) : part)),
    );
  }
  const deliveryParts = submittedUser?.parts.flatMap(
    (part): NonNullable<Parameters<typeof claimSessionTurn>[0]["parts"]>[number][] => {
      if (part.type === "text") return [{ kind: "text", text: part.text }];
      if (part.type !== "file") return [];
      const ref = sessionFileIdFromUrl(part.url, session.id);
      if (!ref) throw new RequestError("invalid Session file reference");
      return [{ kind: "file" as const, ref, filename: part.filename, mediaType: part.mediaType }];
    },
  );
  const activeSkillName = submittedUser ? activatedSkillNameFromParts(submittedUser.parts) : null;
  const capabilities = {
    ...input.capabilities,
    provider: await resolveStepProvider(sessionId, session, input.capabilities.provider),
  };
  const recoverySnapshot = cloudRecoverySnapshot({
    operation,
    capabilities,
    activeSkillName,
  });
  const claim = await claimSessionTurn({
    session,
    requestId: input.requestId,
    principal: input.principal,
    source: input.source,
    expectedRevision: input.expectedRevision,
    operation,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(deliveryParts ? { parts: deliveryParts } : {}),
    recoverySnapshot,
  });
  if (!claim.acquired) {
    if (!claim.streaming) {
      return Response.json(
        { code: "run_settled", message: "Read the journal for this previously accepted request." },
        { status: 409, headers: { "x-agent-run-id": claim.runId, "x-agent-run-state": "settled" } },
      );
    }
    return duplicateActiveRunResponse(
      sessionId,
      claim.runId,
      claim.attemptEpoch,
      input.capabilities.client?.uiAgent === "ui-sdk",
    );
  }
  const liveStream = await launchAdmittedTurn(claim, capabilities, toolCatalog);
  const response = activeRunStreamResponse(liveStream);
  response.headers.set("x-agent-run-started-at", claim.startedAt);
  return response;
}

interface ClaimedAgentRunExecution {
  claim: ClaimedSessionTurn;
  capabilities: TurnCapabilities;
  signal: AbortSignal;
  toolCatalog: ToolCatalog;
  resume?: {
    boundary: Extract<CloudRecoveryClaim, { state: "claimed" }>["boundary"];
  };
}

/** The producer runs independently of HTTP readers, including on a wake with no subscriber. */
function startClaimedAgentRun(execution: ClaimedAgentRunExecution) {
  const { claim, capabilities, toolCatalog, signal: runSignal } = execution;
  const { provider } = capabilities;
  const { session } = claim;
  const runId = claim.token.runId;
  const leaseToken = claim.token;
  const recoveryBoundary = execution.resume?.boundary;
  const kernelSession = runtimeSession(session.id);
  const owner = { turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) };
  const { recoverySnapshot } = claim;
  const { activeSkillName } = recoverySnapshot.execution;
  const uiStream = createUIMessageStream<AnyUIMessage>({
    generateId: () => runId,
    execute: async ({ writer }) => {
      const providers = new Map([[Number(claim.modelRunSettings.revision), provider.id]]);
      const stream = new SessionUIStream({
        sessionId: session.id,
        turnId: runId,
        initialModel: { providerId: provider.id, model: provider.model },
        providerForRevision: (revision) => providers.get(revision),
        resolveUserFileUrl: (part) => (part.ref ? sessionFileUrl(session.id, part.ref) : undefined),
        write: (chunk) => writer.write(chunk),
        publicError: describeStreamError,
      });
      const runtime = createSessionRuntime({
        session: kernelSession,
        owner,
        readExecPolicyRules: () => cloudAgentTree(toolCatalog).readExecPolicyRules(session.id),
        stream,
        open: async ({ processes, resources, initial }) => {
          const modelRunSettings = trackModelRunSettings(claim.modelRunSettings);
          resources.defer(() => modelRunSettings.close());
          modelRunSettings.subscribe((settings) => writer.write(SessionUIStream.settingsChunk(settings, "next-step")));
          const frozenPlugins = await readAgentRunPluginSnapshot(leaseToken);
          const resolvedPlugins = await resolveTurnPluginSnapshot(
            frozenPlugins,
            capabilities.plugins.plugins.map(({ activation }) => activation),
            async () => capabilities.plugins,
          );
          const pluginSnapshot = bindTurnPluginGrants(
            attachPlatformMcpCredential(resolvedPlugins, getServerSettings()),
            leaseToken,
          );
          if (!frozenPlugins) await persistAgentRunPluginSnapshot(leaseToken, pluginSnapshot);
          const delegation = cloudAgentTree(toolCatalog).tools(
            { sessionId: session.id, turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) },
            kernelSession,
            (id) => wakeCloudSession(id, toolCatalog, capabilities),
          );
          publishModelRunSettings(await currentModelRunSettings(leaseToken));
          return CloudKernelHost.create({
            initial,
            processes,
            lease: leaseToken,
            capabilities,
            initialSettings: claim.modelRunSettings,
            latestSettings: () => modelRunSettings.snapshot(),
            capturedSettings: (settings) => {
              if (settings.revision > modelRunSettings.snapshot().revision) publishModelRunSettings(settings);
              providers.set(Number(settings.revision), settings.providerId);
            },
            pluginSnapshot,
            instructionInput: loadInstructionContext(capabilities.memories),
            activeSkillName,
            delegation,
            toolCatalog,
            signal: runSignal,
            emitModelRetry: (event) => writer.write({ type: "data-model-retry", data: event, transient: true }),
            emitContextUsage: (usedTokens, contextProvider, compacted) => {
              const window = resolveContextWindow(contextProvider);
              writer.write({
                type: "data-context-usage",
                data: {
                  contextWindow: contextProvider.contextWindow ?? null,
                  autoCompactAt: window.compactAt,
                  usedTokens,
                  estimated: true,
                  compacted,
                  categories: [{ id: "conversation", tokens: usedTokens }],
                },
                transient: true,
              });
            },
            emitContextCompaction: (event) =>
              writer.write({ type: "data-context-compaction", data: event, transient: true }),
            expectedContextGeneration: recoveryBoundary?.provisional ? undefined : recoveryBoundary,
            persistModelRunBoundary: ({ modelRunId, binding, provider, instructions }) =>
              persistTurnRecoveryBoundary(leaseToken, {
                sessionId: session.id,
                ...binding,
                modelRunId,
                snapshot: {
                  ...recoverySnapshot,
                  execution: {
                    ...recoverySnapshot.execution,
                    instructions,
                    providerBinding: providerResumeBinding(provider),
                  },
                },
              }).then(() => undefined),
          });
        },
        reportError: (error) => logger.error({ err: error, runId }, "Turn host cleanup failed"),
        release: () => releaseRun(leaseToken),
      });
      const result = await runtime.run(runSignal);
      writer.setOutcome(
        result.status === "cancelled"
          ? { status: "aborted" }
          : result.status === "failed"
            ? { status: "failed", error: result.error.message }
            : { status: "completed" },
      );
      await wakeCloudSession(session.id, toolCatalog, capabilities).catch((error) =>
        logger.error({ err: error, sessionId: session.id, runId }, "queued Session Turn dispatch failed"),
      );
    },
    onError: describeStreamError,
  });
  const liveStream = registerActiveRunStream(session.id, runId, leaseToken.attemptEpoch);
  void liveStream
    .consume(uiStream, (error) => {
      abortRun(leaseToken, error);
    })
    .catch((error) => logger.error({ err: error }, "Kernel UI stream consumption failed"))
    .finally(() => releaseActiveRunStream(liveStream));
  return liveStream;
}

export interface WakeSessionTurnDependencies {
  claim: typeof claimCloudTurnRecovery;
  resume: typeof resumeClaimedAgentRun;
  settleInterrupted: typeof settleInterruptedTurnRecovery;
}

const wakeSessionTurnDefaults: WakeSessionTurnDependencies = {
  claim: claimCloudTurnRecovery,
  resume: resumeClaimedAgentRun,
  settleInterrupted: settleInterruptedTurnRecovery,
};

export async function wakeSessionTurn(
  runId: string,
  toolCatalog: ToolCatalog,
  deps: WakeSessionTurnDependencies = wakeSessionTurnDefaults,
) {
  const claim = await deps.claim(runId);
  if (claim?.state === "claimed") {
    void deps.resume(claim, toolCatalog).catch((error) => logger.error({ err: error, runId }, "Turn wake failed"));
  } else if (claim?.state === "interrupted") {
    try {
      await deps.settleInterrupted(claim);
    } catch (error) {
      if (!(error instanceof RuntimeTurnAttemptOwnershipConflictError)) throw error;
    }
  }
}

async function launchAdmittedTurn(claim: ClaimedSessionTurn, capabilities: TurnCapabilities, toolCatalog: ToolCatalog) {
  try {
    return startClaimedAgentRun({ claim, capabilities, signal: registerRunController(claim.token), toolCatalog });
  } catch (error) {
    await closeClaimOnError(claim.token, error);
    throw error;
  }
}

export async function resumeAgentRunResponse(sessionId: string): Promise<Response> {
  await getSessionRecord(sessionId);
  const projection = await runtimeSession(sessionId).load();
  const turnId = projection.view.session.latestTurnId;
  const turn = turnId ? projection.view.turns[turnId] : undefined;
  if (!turnId || turn?.status !== "running") {
    return new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } });
  }
  const active = await getAgentRunById(turnId, sessionId);
  if (!active || active.status === "waiting") {
    return new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } });
  }
  return (
    resumeActiveRunStream(sessionId, active.id, active.attemptEpoch) ??
    detachedActiveRunResponse(active.id, 204, active.attemptEpoch)
  );
}

const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const AUTHORIZATION_MODES = new Set<AuthorizationMode>(["ask-for-approval", "risk-based-approval", "full-access"]);

function providerResumeBinding(provider: RuntimeProviderCapability) {
  return {
    id: provider.id,
    model: provider.model,
    baseUrl: provider.baseUrl,
    contextWindow: provider.contextWindow,
    maxOutputTokens: provider.maxOutputTokens,
    supportsImageInput: provider.supportsImageInput,
    providerKind: provider.providerKind,
  };
}

export interface ClaimedRecoveryDependencies {
  register: typeof registerRunController;
  assertLease: typeof assertRunLease;
  getSession: typeof getSessionRecord;
  getRun: typeof getAgentRunById;
  renewCapabilities(
    boundary: Pick<TurnRecoveryBoundary, "snapshot" | "sessionId">,
    signal: AbortSignal,
  ): Promise<TurnCapabilities>;
  start(execution: ClaimedAgentRunExecution): void;
  settle: typeof settleSessionTurnAttempt;
  release(token: RunLeaseToken): Promise<void>;
}

const claimedRecoveryDefaults: ClaimedRecoveryDependencies = {
  register: registerRunController,
  assertLease: assertRunLease,
  getSession: getSessionRecord,
  getRun: getAgentRunById,
  renewCapabilities: async (boundary, signal) => {
    const ownerSessionId = await delegationRootSessionId(boundary.sessionId);
    return renewTurnCapabilities(
      ownerSessionId,
      boundary.snapshot.execution.providerBinding.id,
      boundary.snapshot.execution.pluginActivations,
      signal,
    );
  },
  start: startClaimedAgentRun,
  settle: settleSessionTurnAttempt,
  release: releaseRun,
};

/** Re-enter only a transactionally claimed physical attempt. Secret-bearing
 * capabilities are renewed through Chat's workload-authenticated owner map. */
export async function resumeClaimedAgentRun(
  recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
  toolCatalog: ToolCatalog,
  deps: ClaimedRecoveryDependencies = claimedRecoveryDefaults,
): Promise<void> {
  const { token, boundary, modelRunSettings } = recovery;
  let signal: AbortSignal | undefined;
  try {
    signal = deps.register(token);
    await deps.assertLease(token);
    signal.throwIfAborted();
    const execution = boundary.snapshot.execution;
    if (!boundary.provisional && boundary.compactorVersion !== RUNTIME_CONTEXT_PROJECTION_VERSION) {
      throw new Error("turn recovery compactor version no longer matches its recovery boundary");
    }
    if (
      modelRunSettings.revision !== boundary.settingsRevision ||
      !matchesModel(execution.providerBinding, modelRunSettings)
    )
      throw new Error("turn recovery provider binding differs from the captured settings revision");
    if (!REASONING_EFFORTS.has(modelRunSettings.reasoningEffort)) {
      throw new Error("turn recovery contains an invalid reasoning effort");
    }
    if (!AUTHORIZATION_MODES.has(modelRunSettings.authorizationMode)) {
      throw new Error("turn recovery contains an invalid authorization mode");
    }
    const [session, renewedCapabilities, run] = await Promise.all([
      deps.getSession(boundary.sessionId),
      deps.renewCapabilities(boundary, signal),
      deps.getRun(token.runId),
    ]);
    signal.throwIfAborted();
    const capabilities: TurnCapabilities = {
      ...renewedCapabilities,
      ...(execution.clientCapabilities ? { client: execution.clientCapabilities } : {}),
    };
    if (!run || run.sessionId !== boundary.sessionId) {
      throw new Error("turn recovery run no longer matches its recovery boundary");
    }
    if (run.status === "cancelling") throw new TurnAbortError("user-cancelled");
    SessionRecovery.validateCapabilities(boundary.snapshot, {
      contextSourceDigest: cloudContextSourceDigest(capabilities),
      providerBinding: providerResumeBinding(capabilities.provider),
    });
    deps.start({
      capabilities,
      signal,
      claim: {
        acquired: true,
        session,
        token,
        startedAt: run.startedAt,
        modelRunSettings,
        historyRevision: boundary.historyRevision,
        recoverySnapshot: boundary.snapshot,
      },
      toolCatalog,
      resume: { boundary },
    });
  } catch (error) {
    await closeClaimOnError(token, signal?.aborted ? signal.reason : error, deps);
  }
}

/** Before the actor opens, the claimant already owns cancellation and lease cleanup. */
async function closeClaimOnError(
  token: RunLeaseToken,
  error: unknown,
  deps: Pick<ClaimedRecoveryDependencies, "settle" | "release"> = claimedRecoveryDefaults,
) {
  try {
    if (
      error instanceof RuntimeTurnAttemptOwnershipConflictError ||
      (error instanceof ConflictError && error.code === "run_lease_lost") ||
      (error instanceof TurnAbortError && error.kind === "ownership-lost")
    )
      return;
    if (!(error instanceof TurnAbortError && error.kind === "user-cancelled")) {
      try {
        await deps.settle(token, { status: "failed", error });
      } catch (settlementError) {
        // Stop can acquire the row lock just before failure settlement.
        if (!(settlementError instanceof TurnAbortError && settlementError.kind === "user-cancelled"))
          throw settlementError;
        await deps.settle(token, { status: "cancelled", reason: settlementError.kind });
        return;
      }
      throw error;
    }
    await deps.settle(token, { status: "cancelled", reason: error.kind });
  } finally {
    await deps.release(token);
  }
}

export async function getAgentRunTrace(sessionId: string, runId: string): Promise<AgentRunTrace> {
  const businessRun = await getAgentRunById(runId, sessionId);
  if (!businessRun) {
    throw new NotFoundError("agent run not found");
  }
  assertRunAccess(sessionId, businessRun);
  const projection = await runtimeSession(sessionId).load();
  const modelRuns = Object.values(projection.view.modelRuns)
    .filter((modelRun) => "turnId" in modelRun.owner && modelRun.owner.turnId === runId)
    .sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0));
  const modelRunIds = new Set(modelRuns.map((modelRun) => modelRun.modelRunId));
  const calls = Object.values(projection.view.calls).filter(
    (call) => "modelRunId" in call.owner && modelRunIds.has(call.owner.modelRunId),
  );
  const usage = modelRuns.reduce(
    (total, modelRun) => ({
      inputTokens: (total.inputTokens ?? 0) + (modelRun.usage?.inputTokens ?? 0),
      outputTokens: (total.outputTokens ?? 0) + (modelRun.usage?.outputTokens ?? 0),
      totalTokens:
        (total.totalTokens ?? 0) + (modelRun.usage ? modelRun.usage.inputTokens + modelRun.usage.outputTokens : 0),
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 } as {
      inputTokens: number | null;
      outputTokens: number | null;
      totalTokens: number | null;
    },
  );
  return {
    runId,
    status: businessRun.status,
    model: modelRuns.at(-1)?.modelId ?? "",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: null,
    reasoningTokens: null,
    totalTokens: usage.totalTokens,
    contextWindow: null,
    steps: modelRuns.map((modelRun, index) => ({
      id: modelRun.modelRunId,
      stepIndex: modelRun.ordinal ?? index,
      kind: "model",
      status: modelRun.status === "settled" ? (modelRun.outcome === "completed" ? "completed" : "failed") : "running",
      summary: modelRun.finishReason ?? modelRun.error?.message ?? null,
      createdAt: modelRun.startedAt,
      finishedAt: modelRun.endedAt ?? null,
      inputTokens: modelRun.usage?.inputTokens ?? null,
      outputTokens: modelRun.usage?.outputTokens ?? null,
      totalTokens: modelRun.usage === undefined ? null : modelRun.usage.inputTokens + modelRun.usage.outputTokens,
      contextSnapshot: null,
    })),
    toolCalls: calls.map((call) => {
      const modelRun = "modelRunId" in call.owner ? projection.view.modelRuns[call.owner.modelRunId] : undefined;
      return {
        id: call.callId,
        stepIndex: modelRun?.ordinal ?? null,
        toolName: call.capability.name,
        status: call.status === "settled" ? (call.outcome === "completed" ? "completed" : "failed") : "running",
        durationMs:
          call.endedAt === undefined
            ? null
            : Math.max(0, new Date(call.endedAt).getTime() - new Date(call.startedAt).getTime()),
        error: call.error?.message ?? call.reason ?? null,
      };
    }),
  };
}

export interface AgentRunTrace {
  runId: string;
  status: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  contextWindow: number | null;
  steps: Array<{
    id: string;
    stepIndex: number;
    kind: string;
    status: string;
    summary: string | null;
    createdAt: string;
    finishedAt: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    contextSnapshot: SessionContextSnapshot | null;
  }>;
  toolCalls: Array<{
    id: string;
    stepIndex: number | null;
    toolName: string;
    status: "running" | "completed" | "failed";
    durationMs: number | null;
    error: string | null;
  }>;
}

export interface SessionContextView {
  contextWindow: number | null;
  autoCompactAt: number | null;
  usedTokens: number;
  estimated: boolean;
  compacted: boolean;
  categories: SessionContextSnapshot["categories"];
}

export async function getSessionContext(sessionId: string): Promise<{ context: SessionContextView | null }> {
  await getSessionRecord(sessionId);
  const projection = await runtimeSession(sessionId).load();
  const latest = Object.values(projection.view.modelRuns)
    .filter((modelRun) => modelRun.status === "settled" && modelRun.usage?.inputTokens != null)
    .sort((left, right) => right.introducedAt - left.introducedAt)[0];
  if (!latest?.usage?.inputTokens) return { context: null };
  return {
    context: {
      contextWindow: null,
      autoCompactAt: null,
      usedTokens: latest.usage.inputTokens,
      estimated: false,
      compacted: Object.keys(projection.view.contextChanges).length > 0,
      categories: [{ id: "session", tokens: latest.usage.inputTokens }],
    },
  };
}
