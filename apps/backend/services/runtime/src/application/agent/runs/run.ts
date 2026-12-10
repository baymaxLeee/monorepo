import {
  canonicalDigest,
  committedSessionChunks,
  sessionTitleChunk,
  AgentTreeController,
  normalizePersistedTurnPluginSnapshot,
  openSessionCommitPublisher,
  replaySessionAssistant,
  createSessionRuntime,
  resolveContextWindow,
  resolveTurnPluginSnapshot,
  type AuthorizationMode,
  type Principal,
  type ResponseValue,
  type SessionContextSnapshot,
  type PersistedTurnRecoverySnapshot,
} from "@repo/agent-runtime";
import { createUIMessageStream, type UIMessage, validateUIMessages } from "ai";

import { type ReasoningEffort } from "#runtime/provider-model";

import { getServerSettings } from "../../../config/server.js";
import {
  attachPlatformMcpCredential,
  bindTurnPluginGrants,
} from "../../../infrastructure/clients/plugin-capabilities.js";
import { renewTurnCapabilities } from "../../../infrastructure/clients/step-provider.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { NotFoundError, RequestError } from "../../errors.js";
import { publishModelRunSettings, trackModelRunSettings, type ModelRunSettings } from "../../model-run-settings.js";
import { quotaFailureMessage } from "../../quota-errors.js";
import {
  getSessionRecord,
  createChildStore,
  deleteSession,
  findStoredChild,
  readForkHistory,
  listMessages,
  runtimeSession,
  submitSessionInteractionResponse,
  type Message,
} from "../../session-runtime.js";
import { chatDataSchemas, chatMessageMetadataSchema } from "../chat-ui-schema.js";
import type { ContextCategoryId } from "../context/context-snapshot.js";
import {
  activatedSkillNameFromParts,
  authorizedUserFilePart,
  sessionFileIdFromUrl,
  sessionFileUrl,
} from "../context/file-parts.js";
import { loadInstructionContext } from "../context/instruction-loader.js";
import { CONTEXT_COMPACTOR_VERSION } from "../context/model-context.js";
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
import { cancelRun, registerRunController, releaseRun, runAbortKind } from "./lease.js";
import {
  listQueuedSessions,
  currentModelRunSettings,
  bootCloudTurn,
  claimCloudTurnRecovery,
  prepareClaimedTurnRecovery,
  settleInterruptedTurnRecovery,
  claimSessionTurn,
  getAgentRunById,
  loadClaimedTurnRecovery,
  latestTurnRecoveryBoundary,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  type AgentRunOperation,
  type ClaimedSessionTurn,
  type CloudRecoveryClaim,
  type RunLeaseToken,
  type TurnRecoveryBoundary,
  parkTurnAttempt,
  settleSessionTurnAttempt,
} from "./physical.js";
import { reconcileSandboxExecutions } from "./sandbox-executions.js";

export interface RunAgentInput {
  reasoningEffort: ReasoningEffort;
  /** Frozen upper-host capabilities for exactly this admitted Turn. */
  capabilities: TurnCapabilities;
  trigger: "submit-message" | "regenerate-message";
  messageId?: string;
  expectedRevision: number;
  requestId: string;
}

function cloudRecoverySnapshot(input: {
  readonly operation: Exclude<AgentRunOperation, "recovery">;
  readonly reasoningEffort: string;
  readonly authorizationMode: AuthorizationMode;
  readonly capabilities: TurnCapabilities;
  readonly activeSkillName: string | null;
}): PersistedTurnRecoverySnapshot {
  return {
    schemaVersion: 1,
    execution: {
      operation:
        input.operation === "regenerate-message"
          ? "regenerate"
          : input.operation === "interaction-response"
            ? "interaction-response"
            : "delivery",
      reasoningEffort: input.reasoningEffort,
      authorizationMode: input.authorizationMode,
      pluginActivations: input.capabilities.plugins.plugins.map(({ activation }) => activation),
      contextSourceDigest: cloudContextSourceDigest(input.capabilities),
      skills: input.capabilities.skills.map(({ id, name, description }) => ({ id, name, description })),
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
  loadRecovery: typeof loadClaimedTurnRecovery;
  dispatch(recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>, toolCatalog: ToolCatalog): void;
  fail(token: RunLeaseToken, error: unknown): Promise<void>;
  release(token: RunLeaseToken): Promise<void>;
}

const interactionResponseRunDefaults: InteractionResponseRunDependencies = {
  submit: submitSessionInteractionResponse,
  loadRecovery: loadClaimedTurnRecovery,
  dispatch(recovery, toolCatalog) {
    void resumeClaimedAgentRun(recovery, toolCatalog).catch((error) =>
      logger.error({ err: error, runId: recovery.token.runId }, "Interaction response run failed"),
    );
  },
  fail: async (token, error) => settleSessionTurnAttempt(token, { status: "failed", error }),
  release: releaseRun,
};

/** Admit a durable Interaction response, then dispatch the exact physical
 * attempt installed by that transaction. Only the winning commit dispatches. */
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
  const admitted = await deps.submit(sessionId, command, responder);
  const token = admitted.token;
  if (!admitted.admitted || !token) {
    const { token: _token, admitted: _admitted, ...result } = admitted;
    return result;
  }
  try {
    const recovery = await deps.loadRecovery(token);
    deps.dispatch(recovery, toolCatalog);
  } catch (error) {
    await deps
      .fail(token, error)
      .catch((finishError) =>
        logger.error({ err: finishError, runId: token.runId }, "failed to terminalize Interaction response attempt"),
      );
    await deps.release(token).catch(() => undefined);
    throw error;
  }
  const { admitted: _admitted, token: _token, ...result } = admitted;
  return result;
}

async function wakeCloudSession(sessionId: string, toolCatalog: ToolCatalog, inherited?: TurnCapabilities) {
  const { view } = await runtimeSession(sessionId).load();
  const active = view.session.latestTurnId;
  if (active && view.turns[active]?.status === "running") {
    await wakeSessionTurn(active, toolCatalog);
    return;
  }
  await dispatchQueuedSession(sessionId, toolCatalog, async (providerId) => {
    if (inherited?.provider.id === providerId) return inherited;
    const parent = await delegatedParent(sessionId);
    const owner = parent ? await runtimeSession(parent.sessionId).load() : { view };
    const turnId = parent ? owner.view.session.latestTurnId : active;
    if (!turnId) throw new Error("Queued Turn has no capability source");
    const boundary = await latestTurnRecoveryBoundary(parent?.sessionId ?? sessionId, turnId);
    return renewTurnCapabilities(
      await delegationRootSessionId(sessionId),
      providerId,
      boundary.snapshot.execution.pluginActivations,
    );
  });
}

const agentTrees = new WeakMap<ToolCatalog, AgentTreeController<DelegationToolContext>>();

function cloudAgentTree(toolCatalog: ToolCatalog) {
  const existing = agentTrees.get(toolCatalog);
  if (existing) return existing;
  const controller = new AgentTreeController<DelegationToolContext>({
    open: runtimeSession,
    parentOf: delegatedParent,
    async openChild(work) {
      const source = await getSessionRecord(work.parentSessionId);
      const existing = await getSessionRecord(work.childSessionId).catch((error) => {
        if (error instanceof NotFoundError) return null;
        throw error;
      });
      if (!existing) await createChildStore(source, work.childSessionId);
      return runtimeSession(work.childSessionId);
    },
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
  await Promise.all(
    (await listQueuedSessions()).map(({ id }) =>
      wakeCloudSession(id, toolCatalog).catch((error) =>
        logger.error({ err: error, sessionId: id }, "Queued Session wake failed"),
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
): Exclude<AgentRunOperation, "interaction-response" | "recovery"> {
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

function partsFromPersistedContent(content: Message["content"]): AnyUIMessage["parts"] | null {
  if (content && typeof content === "object" && Array.isArray(content.parts)) {
    return content.parts as AnyUIMessage["parts"];
  }
  return null;
}

function persistedMessageToUiMessage(message: Message): AnyUIMessage {
  // Turn duration is display data and must not change the frozen model-history digest on backfill.
  const { durationMs: _durationMs, ...metadata } = message.content.metadata ?? {};
  return {
    id: message.id,
    role: message.role,
    parts: partsFromPersistedContent(message.content) ?? [],
    ...(message.content.metadata && { metadata }),
  } as AnyUIMessage;
}

export function persistedMessagesToModelUiMessages(messages: Message[]): AnyUIMessage[] {
  return messages
    .filter((message) => message.role !== "assistant" || message.status === "ok")
    .map(persistedMessageToUiMessage);
}

export async function createAgentRunResponse(
  sessionId: string,
  uiMessagesInput: unknown[],
  input: Omit<RunAgentInput, "reasoningEffort"> & Pick<Parameters<typeof claimSessionTurn>[0], "principal" | "source">,
  toolCatalog: ToolCatalog,
): Promise<Response> {
  const provider = input.capabilities.provider;
  if ((provider.providerKind ?? "chat") !== "chat") {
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
  const recoverySnapshot = cloudRecoverySnapshot({
    operation,
    reasoningEffort: session.reasoningEffort,
    authorizationMode: session.authorizationMode as AuthorizationMode,
    capabilities: input.capabilities,
    activeSkillName,
  });
  const claim = await claimSessionTurn({
    sessionId: session.id,
    requestId: input.requestId,
    principal: input.principal,
    source: input.source,
    expectedRevision: input.expectedRevision,
    operation,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(deliveryParts ? { parts: deliveryParts } : {}),
    recoverySnapshot,
  });
  if (claim.duplicate) {
    if (!claim.streaming) {
      return Response.json(
        { code: "run_settled", message: "Read the journal for this previously accepted request." },
        { status: 409, headers: { "x-agent-run-id": claim.token.runId, "x-agent-run-state": "settled" } },
      );
    }
    return duplicateActiveRunResponse(
      sessionId,
      claim.token.runId,
      claim.token.attemptEpoch,
      input.capabilities.client?.uiAgent === "ui-sdk",
    );
  }
  const response = await executeClaimedAgentRunResponse({
    session,
    provider,
    claim,
    operation,
    input: { ...input, reasoningEffort: claim.settings.reasoningEffort as ReasoningEffort },
    toolCatalog,
    authorizationMode: claim.settings.authorizationMode as AuthorizationMode,
  });
  response.headers.set("x-agent-run-started-at", claim.startedAt);
  return response;
}

interface ClaimedAgentRunExecution {
  session: Awaited<ReturnType<typeof getSessionRecord>>;
  provider: RuntimeProviderCapability;
  claim: ClaimedSessionTurn;
  operation: Exclude<AgentRunOperation, "recovery">;
  input: RunAgentInput;
  toolCatalog: ToolCatalog;
  authorizationMode: AuthorizationMode;
  resume?: {
    boundary: TurnRecoveryBoundary;
  };
}

async function executeClaimedAgentRunResponse(execution: ClaimedAgentRunExecution): Promise<Response> {
  const { session, provider, claim, operation, input, toolCatalog, authorizationMode } = execution;
  const runId = claim.token.runId;
  const leaseToken = claim.token;
  const liveStream = registerActiveRunStream(session.id, runId, leaseToken.attemptEpoch);
  const runSignal = registerRunController(leaseToken);
  const kernelSession = runtimeSession(session.id);
  const initialProjection = await kernelSession.load();
  const { view: initialView } = initialProjection;
  const saved = await listMessages(session.id, initialView);
  const modelUiMessages = persistedMessagesToModelUiMessages(saved);
  const latestUser = [...modelUiMessages].reverse().find((message) => message.role === "user");
  const resolvedPlugins = await resolveTurnPluginSnapshot(
    await readAgentRunPluginSnapshot(leaseToken),
    input.capabilities.plugins.plugins.map(({ activation }) => activation),
    async () => input.capabilities.plugins,
  );
  const pluginSnapshot = bindTurnPluginGrants(
    attachPlatformMcpCredential(resolvedPlugins, getServerSettings()),
    leaseToken,
  );
  await persistAgentRunPluginSnapshot(leaseToken, pluginSnapshot);
  const recoverySnapshot =
    execution.resume?.boundary.snapshot ??
    claim.recoverySnapshot ??
    cloudRecoverySnapshot({
      operation,
      reasoningEffort: input.reasoningEffort,
      authorizationMode,
      capabilities: input.capabilities,
      activeSkillName: latestUser ? activatedSkillNameFromParts(latestUser.parts) : null,
    });
  const modelRunSettings = trackModelRunSettings(claim.modelRunSettings);
  const activeSkillName = recoverySnapshot.execution.activeSkillName;
  const delegation = cloudAgentTree(toolCatalog).tools(
    { sessionId: session.id, turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) },
    kernelSession,
    (id) => wakeCloudSession(id, toolCatalog, input.capabilities),
  );
  let host: CloudKernelHost | undefined;
  let commitPublisher: ReturnType<typeof openSessionCommitPublisher> | undefined;
  const commitPublication = new AbortController();
  runSignal.addEventListener(
    "abort",
    () => {
      if (runAbortKind(runSignal) === "ownership-lost") commitPublication.abort(runSignal.reason);
    },
    { once: true },
  );

  let terminalized = false;

  const uiStream = createUIMessageStream<AnyUIMessage>({
    originalMessages: modelUiMessages,
    generateId: () => runId,
    execute: async ({ writer }) => {
      const stored = saved.find((message) => message.id === runId);
      const prefix = stored && persistedMessageToUiMessage(stored);
      for (const chunk of replaySessionAssistant({
        id: runId,
        role: "assistant",
        parts: prefix?.parts ?? [],
        metadata: prefix?.metadata ?? {
          runId,
          providerId: provider.id,
          model: provider.model,
          responseId: null,
          parentResponseId: null,
          status: "streaming",
          historyRevision: claim.historyRevision,
        },
      }))
        writer.write(chunk);
      const title = sessionTitleChunk(initialView, runId);
      if (title) writer.write(title);
      commitPublisher = openSessionCommitPublisher({
        session: kernelSession,
        initial: initialProjection,
        signal: commitPublication.signal,
        deliver: (line, view) => {
          for (const chunk of committedSessionChunks(line, view, session.id, runId, {
            resolveUserFileUrl: (part) => (part.ref ? sessionFileUrl(session.id, part.ref) : undefined),
          }))
            writer.write(chunk);
        },
      });
      try {
        const emitSettings = (settings: ModelRunSettings, effectiveAt: "next-step" | "current-step") =>
          writer.write({
            type: "data-session-settings",
            transient: true,
            data: {
              providerId: settings.providerId,
              reasoningEffort: settings.reasoningEffort,
              authorizationMode: settings.authorizationMode,
              settingsRevision: settings.revision.toString(),
              effectiveAt,
            },
          });
        modelRunSettings.subscribe((settings) => emitSettings(settings, "next-step"));
        publishModelRunSettings(await currentModelRunSettings(leaseToken));
        host = await CloudKernelHost.create({
          session: kernelSession,
          commits: commitPublisher,
          lease: leaseToken,
          provider,
          capabilities: input.capabilities,
          authorizationMode,
          modelRunSettings,
          capturedSettings: (settings) => emitSettings(settings, "current-step"),
          pluginSnapshot,
          instructionInput: loadInstructionContext(input.capabilities.memories),
          activeSkillName,
          delegation,
          toolCatalog,
          signal: runSignal,
          originalMessages: modelUiMessages,
          assistantMessageId: runId,
          publishModelChunk: (chunk) => writer.write(chunk),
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
          expectedContextGeneration: execution.resume?.boundary.provisional ? undefined : execution.resume?.boundary,
          persistModelRunBoundary: ({ stepIndex, modelRunId, binding, provider, settings, instructions }) =>
            persistTurnRecoveryBoundary(leaseToken, {
              sessionId: session.id,
              ...binding,
              stepIndex,
              modelRunId,
              snapshot: {
                ...recoverySnapshot,
                execution: {
                  ...recoverySnapshot.execution,
                  instructions,
                  authorizationMode: settings.authorizationMode,
                  providerBinding: providerResumeBinding(provider),
                },
              },
            }).then(() => undefined),
        });
        if (!execution.resume || execution.resume.boundary.provisional)
          await persistTurnRecoveryBoundary(leaseToken, {
            sessionId: session.id,
            ...(await host.recoveryBinding()),
            snapshot: {
              ...recoverySnapshot,
              execution: { ...recoverySnapshot.execution, instructions: host.instructionSnapshot },
            },
          });
        const runtime = createSessionRuntime({
          readExecPolicyRules: () => cloudAgentTree(toolCatalog).readExecPolicyRules(session.id),
          session: kernelSession,
          owner: { turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) },
          frozenSettings: host.frozenSettings,
          frozenCatalog: host.frozenCatalog,
          modelHost: host,
          executionHost: host,
          lifecycleHost: host,
        });
        const result = await runtime.run(runSignal).finally(() => runtime[Symbol.asyncDispose]());
        if (result.status === "waiting") {
          await host[Symbol.asyncDispose]();
          await parkTurnAttempt(leaseToken, await host.recoveryBinding());
        }
        terminalized = true;
        const projection = await runtimeSession(session.id).load();
        await commitPublisher.publishedThrough(projection.position);
        const latestRun = Object.values(projection.view.modelRuns)
          .filter((candidate) => "turnId" in candidate.owner && candidate.owner.turnId === runId)
          .sort((left, right) => right.introducedAt - left.introducedAt)[0];
        writer.setOutcome(
          result.status === "cancelled"
            ? { status: "aborted" }
            : result.status === "failed"
              ? { status: "failed", error: result.error.message }
              : { status: "completed" },
        );
        writer.write({
          type: "finish",
          finishReason:
            result.status === "failed"
              ? "error"
              : latestRun?.finishReason === "stop" ||
                  latestRun?.finishReason === "length" ||
                  latestRun?.finishReason === "content-filter" ||
                  latestRun?.finishReason === "tool-calls" ||
                  latestRun?.finishReason === "error" ||
                  latestRun?.finishReason === "other"
                ? latestRun.finishReason
                : result.status === "waiting"
                  ? "tool-calls"
                  : "stop",
          messageMetadata: (await listMessages(session.id, projection.view)).find((message) => message.id === runId)
            ?.content.metadata,
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        const abortKind = runAbortKind(runSignal);
        if (abortKind !== "ownership-lost") {
          await settleSessionTurnAttempt(
            leaseToken,
            abortKind === "user-cancelled"
              ? { status: "cancelled", reason: "user-cancelled" }
              : { status: "failed", error: failure },
          ).catch(() => undefined);
        }
        terminalized = true;
        writer.setOutcome(
          abortKind === "user-cancelled" ? { status: "aborted" } : { status: "failed", error: failure },
        );
        throw failure;
      } finally {
        commitPublication.abort();
        await commitPublisher?.[Symbol.asyncDispose]();
        await host?.[Symbol.asyncDispose]().catch((error) =>
          logger.error({ err: error, runId }, "Turn host cleanup failed"),
        );
        modelRunSettings.close();
        await releaseRun(leaseToken).catch((error) => logger.error({ err: error, runId }, "lease release failed"));
        if (terminalized) {
          await wakeSessionTurn(runId, toolCatalog);
          await dispatchQueuedAgentRun(execution).catch((error) =>
            logger.error({ err: error, sessionId: session.id, runId }, "queued Session Turn dispatch failed"),
          );
        }
      }
    },
    onError: describeStreamError,
  });

  const response = activeRunStreamResponse(liveStream);
  void liveStream
    .consume(uiStream, async (error) => {
      if (!terminalized) {
        await settleSessionTurnAttempt(leaseToken, { status: "failed", error }).catch(() => undefined);
        await releaseRun(leaseToken).catch(() => undefined);
      }
    })
    .catch((error) => logger.error({ err: error }, "Kernel UI stream consumption failed"))
    .finally(() => releaseActiveRunStream(liveStream));
  return response;
}

async function dispatchQueuedAgentRun(previous: ClaimedAgentRunExecution): Promise<void> {
  return dispatchQueuedSession(previous.session.id, previous.toolCatalog, async (providerId) => {
    if (previous.provider.id === providerId) return previous.input.capabilities;
    const activations = previous.input.capabilities.plugins.plugins.map(({ activation }) => activation);
    const renewed = await renewTurnCapabilities(
      await delegationRootSessionId(previous.session.id),
      providerId,
      activations,
    );
    return { ...renewed, client: previous.input.capabilities.client };
  });
}

export interface WakeSessionTurnDependencies {
  claim: typeof claimCloudTurnRecovery;
  reconcileSandboxes: typeof reconcileSandboxExecutions;
  prepare: typeof prepareClaimedTurnRecovery;
  resume: typeof resumeClaimedAgentRun;
  settleInterrupted: typeof settleInterruptedTurnRecovery;
}

const wakeSessionTurnDefaults: WakeSessionTurnDependencies = {
  claim: claimCloudTurnRecovery,
  reconcileSandboxes: reconcileSandboxExecutions,
  prepare: prepareClaimedTurnRecovery,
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
    await deps.reconcileSandboxes();
    const prepared = await deps.prepare(claim);
    void deps.resume(prepared, toolCatalog).catch((error) => logger.error({ err: error, runId }, "Turn wake failed"));
  } else if (claim?.state === "interrupted") await deps.settleInterrupted(claim);
}

async function dispatchQueuedSession(
  sessionId: string,
  toolCatalog: ToolCatalog,
  authorize: (providerId: string) => Promise<TurnCapabilities>,
): Promise<void> {
  const session = await getSessionRecord(sessionId);
  const capabilities = await authorize(session.providerId);
  const snapshot = cloudRecoverySnapshot({
    operation: "submit-message",
    reasoningEffort: session.reasoningEffort,
    authorizationMode: session.authorizationMode as AuthorizationMode,
    capabilities,
    activeSkillName: null,
  });
  const claim = await bootCloudTurn(sessionId, snapshot);
  if (!claim) return;
  try {
    const response = await executeClaimedAgentRunResponse({
      session: claim.session,
      provider: capabilities.provider,
      claim,
      operation: "submit-message",
      input: {
        reasoningEffort: claim.settings.reasoningEffort as ReasoningEffort,
        capabilities,
        trigger: "submit-message",
        expectedRevision: claim.historyRevision,
        requestId: `queued-${claim.token.runId}`,
      },
      toolCatalog,
      authorizationMode: claim.settings.authorizationMode as AuthorizationMode,
    });
    void response
      .arrayBuffer()
      .catch((error) =>
        logger.error(
          { err: error, sessionId: claim.session.id, runId: claim.token.runId },
          "queued Session Turn stream drain failed",
        ),
      );
  } catch (error) {
    await settleSessionTurnAttempt(claim.token, { status: "failed", error }).catch(() => undefined);
    await releaseRun(claim.token).catch(() => undefined);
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
  getSession: typeof getSessionRecord;
  getRun: typeof getAgentRunById;
  renewCapabilities(boundary: TurnRecoveryBoundary, token: RunLeaseToken): Promise<TurnCapabilities>;
  execute(execution: ClaimedAgentRunExecution): Promise<Pick<Response, "arrayBuffer">>;
  fail(token: RunLeaseToken, error: unknown): Promise<void>;
  release(token: RunLeaseToken): Promise<void>;
}

const claimedRecoveryDefaults: ClaimedRecoveryDependencies = {
  getSession: getSessionRecord,
  getRun: getAgentRunById,
  renewCapabilities: async (boundary) => {
    const ownerSessionId = await delegationRootSessionId(boundary.sessionId);
    return renewTurnCapabilities(
      ownerSessionId,
      boundary.snapshot.execution.providerBinding.id,
      boundary.snapshot.execution.pluginActivations,
    );
  },
  execute: executeClaimedAgentRunResponse,
  fail: async (token, error) => {
    await settleSessionTurnAttempt(token, { status: "failed", error });
  },
  release: releaseRun,
};

/** Re-enter only a transactionally claimed physical attempt. Secret-bearing
 * capabilities are renewed through Chat's workload-authenticated owner map. */
export async function resumeClaimedAgentRun(
  recovery: Extract<CloudRecoveryClaim, { state: "claimed" }>,
  toolCatalog: ToolCatalog,
  deps: ClaimedRecoveryDependencies = claimedRecoveryDefaults,
): Promise<void> {
  const { boundary, token } = recovery;
  try {
    const execution = boundary.snapshot.execution;
    if (boundary.compactorVersion !== CONTEXT_COMPACTOR_VERSION) {
      throw new Error("turn recovery compactor version no longer matches its recovery boundary");
    }
    if (!REASONING_EFFORTS.has(execution.reasoningEffort as ReasoningEffort)) {
      throw new Error("turn recovery contains an invalid reasoning effort");
    }
    if (!AUTHORIZATION_MODES.has(execution.authorizationMode as AuthorizationMode)) {
      throw new Error("turn recovery contains an invalid authorization mode");
    }
    const [session, renewedCapabilities, run] = await Promise.all([
      deps.getSession(boundary.sessionId),
      deps.renewCapabilities(boundary, token),
      deps.getRun(token.runId),
    ]);
    const capabilities: TurnCapabilities = {
      ...renewedCapabilities,
      ...(execution.clientCapabilities ? { client: execution.clientCapabilities } : {}),
    };
    if (cloudContextSourceDigest(capabilities) !== execution.contextSourceDigest) {
      throw new Error("turn recovery context capabilities changed after the attempt was admitted");
    }
    const provider = capabilities.provider;
    if (!run || run.sessionId !== boundary.sessionId) {
      throw new Error("turn recovery run no longer matches its recovery boundary");
    }
    if (canonicalDigest(providerResumeBinding(provider)) !== canonicalDigest(execution.providerBinding)) {
      throw new Error("turn recovery provider binding changed after the attempt was admitted");
    }
    const resumedOperation: Exclude<AgentRunOperation, "recovery"> =
      execution.operation === "regenerate"
        ? "regenerate-message"
        : execution.operation === "interaction-response"
          ? "interaction-response"
          : "submit-message";
    const response = await deps.execute({
      session,
      provider,
      claim: {
        session,
        token,
        startedAt: run.startedAt,
        duplicate: false,
        settings: {
          reasoningEffort: execution.reasoningEffort,
          authorizationMode: execution.authorizationMode,
        },
        workspaceGeneration: run.workspaceGeneration,
        modelRunSettings: recovery.modelRunSettings,
        historyRevision: boundary.historyRevision,
        streaming: true,
      },
      operation: resumedOperation,
      input: {
        reasoningEffort: execution.reasoningEffort as ReasoningEffort,
        capabilities,
        trigger: execution.operation === "regenerate" ? "regenerate-message" : "submit-message",
        expectedRevision: boundary.historyRevision,
        requestId: `recovery-${token.runId}-${token.attemptEpoch.toString()}`,
      },
      toolCatalog,
      authorizationMode: execution.authorizationMode as AuthorizationMode,
      resume: { boundary },
    });
    await response.arrayBuffer();
  } catch (error) {
    await deps
      .fail(token, error)
      .catch((finishError) =>
        logger.error({ err: finishError, runId: token.runId }, "failed to terminalize recovered run"),
      );
    await deps.release(token).catch(() => undefined);
    throw error;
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
  categories: Array<{
    id: ContextCategoryId;
    tokens: number;
  }>;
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
