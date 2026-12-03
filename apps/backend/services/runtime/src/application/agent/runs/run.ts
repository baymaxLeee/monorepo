import { createHash } from "node:crypto";

import {
  freezeToolResultOutput,
  RuntimeSessionExecution,
  SessionKernelDriver,
  rebaseSessionContextSnapshot,
  startTurnTimer,
  resolveContextWindow,
  shouldResetStoredResponseLineage,
  resolveTurnPluginSnapshot,
  type AuthorizationMode,
  type ContextCompactionEvent,
  type ModelRetryEvent,
  type ResponseValue,
  type SessionContextSnapshot,
  restoreToolLoadout,
} from "@repo/agent-runtime";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type Experimental_SteeringMessageUIPart,
  validateUIMessages,
} from "ai";

import { isArkStoredResponseReference, type ReasoningEffort } from "#runtime/provider-model";

import { getServerSettings } from "../../../config/server.js";
import {
  attachPlatformMcpCredential,
  bindTurnPluginGrants,
} from "../../../infrastructure/clients/plugin-capabilities.js";
import { renewTurnCapabilities } from "../../../infrastructure/clients/step-provider.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { NotFoundError, RequestError } from "../../errors.js";
import { trackModelRunSettings, type ModelRunSettings } from "../../model-run-settings.js";
import { getSessionAttachment } from "../../session-files.js";
import {
  getSessionRecord,
  forkSessionFromHistory,
  listMessages,
  runtimeSession,
  submitSessionInteractionResponse,
  type Message,
} from "../../session-runtime.js";
import { chatDataSchemas, chatMessageMetadataSchema, type ChatUIDataTypes } from "../chat-ui-schema.js";
import type { ContextCategoryId } from "../context/context-snapshot.js";
import { activatedSkillNameFromParts, authorizedUserFilePart, sessionFileIdFromUrl } from "../context/file-parts.js";
import { loadInstructionContext } from "../context/instruction-loader.js";
import { CONTEXT_COMPACTOR_VERSION, projectModelContext } from "../context/model-context.js";
import { transformFilePartsForModel } from "../context/model-files.js";
import { addUsage, EMPTY_USAGE, extractUsageTokens, type UsageTokens } from "../observability/lifecycle.js";
import {
  activeRunStreamResponse,
  detachedActiveRunResponse,
  duplicateActiveRunResponse,
  registerActiveRunStream,
  releaseActiveRunStream,
  resumeActiveRunStream,
} from "../streams/live.js";
import { createPublishedAgentPartStream } from "../streams/native-parts.js";
import type { ToolCatalog } from "../tools/catalog.js";
import type { RuntimeProviderCapability, TurnCapabilities } from "./capabilities.js";
import { CloudKernelHost } from "./cloud-kernel-host.js";
import {
  createSessionDelegationPort,
  delegationCapabilityOwnerSessionId,
  listRunningDelegatedTasks,
  loadDelegatedTaskWork,
  settleDelegatedTask,
  type DelegationSchedulerPort,
  type DelegatedTaskWork,
} from "./delegation.js";
import { abortRun, cancelRun, registerRunController, releaseRun, runAbortKind } from "./lease.js";
import { compactHistoricalSkillOutputs } from "./model-history.js";
import {
  claimQueuedSessionTurn,
  claimSessionTurn,
  getAgentRunById,
  loadClaimedTurnRecovery,
  latestTurnRecoveryBoundary,
  persistAgentRunPluginSnapshot,
  persistTurnRecoveryBoundary,
  readAgentRunPluginSnapshot,
  type AgentRunOperation,
  type ClaimedSessionTurn,
  type OrphanedTurnRecovery,
  type RunLeaseToken,
  type TurnRecoveryBoundary,
  settlePhysicalTurnAttempt,
  settleSessionTurnAttempt,
} from "./physical.js";
import { terminalStreamError } from "./stream-outcome.js";

export interface RunAgentInput {
  reasoningEffort: ReasoningEffort;
  /** Frozen upper-host capabilities for exactly this admitted Turn. */
  capabilities: TurnCapabilities;
  trigger: "submit-message" | "regenerate-message";
  messageId?: string;
  expectedRevision: number;
  requestId: string;
  generateTitle?: boolean;
}

type AnyUIMessage = UIMessage<unknown, any, any>;

const dispatchedInteractionAttempts = new Map<string, Promise<void>>();
const dispatchedDelegatedTasks = new Map<string, Promise<void>>();

function interactionAttemptKey(token: RunLeaseToken): string {
  return `${token.sessionId}\0${token.runId}\0${token.attemptEpoch.toString()}`;
}

export interface InteractionResponseRunDependencies {
  submit: typeof submitSessionInteractionResponse;
  loadRecovery: typeof loadClaimedTurnRecovery;
  getRun: typeof getAgentRunById;
  settleClientCall?(
    sessionId: string,
    interactionId: string,
    token: RunLeaseToken,
    value?: ResponseValue,
  ): Promise<void>;
  dispatch(recovery: Extract<OrphanedTurnRecovery, { state: "claimed" }>, toolCatalog: ToolCatalog): void;
  fail(token: RunLeaseToken, error: unknown): Promise<void>;
  release(token: RunLeaseToken): Promise<void>;
}

async function settleClientInteraction(
  sessionId: string,
  interactionId: string,
  token: RunLeaseToken,
  value?: ResponseValue,
): Promise<void> {
  const projection = await runtimeSession(sessionId).load();
  const interaction = projection.view.interactions[interactionId];
  const call =
    interaction && "callId" in interaction.subject ? projection.view.calls[interaction.subject.callId] : undefined;
  if (call?.executionOwner !== "client" || call.status === "settled") return;
  const running = Object.values(projection.view.attempts).find(
    (attempt) => attempt.callId === call.callId && attempt.status === "running",
  );
  if (!running) throw new Error(`Client Call ${call.callId} has no claimed Runtime Attempt`);
  const clientResult = value?.data ?? null;
  await new RuntimeSessionExecution(
    runtimeSession(sessionId).forTurnAttempt(token.runId, Number(token.attemptEpoch)),
    token.runId,
    running.turnAttemptEpoch,
    call.catalogRevision,
    running.policyRevision,
    running.sandboxProfile,
    running.workspaceGeneration,
  ).settleCallExecution({
    callId: call.callId,
    outcome: "completed",
    output: clientResult,
    modelOutput: freezeToolResultOutput({ type: "json", value: clientResult }),
  });
}

const interactionResponseRunDefaults: InteractionResponseRunDependencies = {
  submit: submitSessionInteractionResponse,
  loadRecovery: loadClaimedTurnRecovery,
  getRun: getAgentRunById,
  settleClientCall: settleClientInteraction,
  dispatch(recovery, toolCatalog) {
    const key = interactionAttemptKey(recovery.token);
    if (dispatchedInteractionAttempts.has(key)) return;
    const running = Promise.resolve()
      .then(() => resumeClaimedAgentRun(recovery, toolCatalog))
      .catch((error) => logger.error({ err: error, runId: recovery.token.runId }, "Interaction response run failed"))
      .finally(() => dispatchedInteractionAttempts.delete(key));
    dispatchedInteractionAttempts.set(key, running);
  },
  fail: async (token, error) => settleSessionTurnAttempt(token, { status: "failed", error }),
  release: releaseRun,
};

/** Admit a durable Interaction response, then dispatch the exact physical
 * attempt installed by that transaction. Replays can only redispatch the same
 * still-running owner and never create another attempt. */
export async function createInteractionResponse(
  sessionId: string,
  command: {
    interactionId: string;
    subjectRevision: number;
    idempotencyKey: string;
    value?: ResponseValue;
  },
  responder: { principalId: string; channel: string },
  toolCatalog: ToolCatalog,
  deps: InteractionResponseRunDependencies = interactionResponseRunDefaults,
) {
  const admitted = await deps.submit(sessionId, command, responder);
  if (!admitted.admitted) {
    const run = await deps.getRun(admitted.token.runId, admitted.token.sessionId);
    if (!run || !["preparing", "running"].includes(run.status)) {
      const { admitted: _admitted, token: _token, ...result } = admitted;
      return result;
    }
  }
  try {
    await deps.settleClientCall?.(sessionId, command.interactionId, admitted.token, command.value);
    const recovery = await deps.loadRecovery(admitted.token);
    deps.dispatch(recovery, toolCatalog);
  } catch (error) {
    await deps
      .fail(admitted.token, error)
      .catch((finishError) =>
        logger.error(
          { err: finishError, runId: admitted.token.runId },
          "failed to terminalize Interaction response attempt",
        ),
      );
    await deps.release(admitted.token).catch(() => undefined);
    throw error;
  }
  const { admitted: _admitted, token: _token, ...result } = admitted;
  return result;
}

function delegatedTurnId(sessionId: string, requestId: string): string {
  return createHash("sha256").update(["turn", sessionId, requestId].join("\0")).digest("hex").slice(0, 32);
}

function delegatedMessageId(childDeliveryId: string): string {
  return createHash("sha256").update(`delegation-message\0${childDeliveryId}`).digest("hex").slice(0, 32);
}

async function ensureDelegatedChildSession(work: DelegatedTaskWork): Promise<void> {
  try {
    await getSessionRecord(work.childSessionId);
    return;
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
  const source = await getSessionRecord(work.parentSessionId);
  const history = work.forkTurns === "all" ? await listMessages(work.parentSessionId) : [];
  await forkSessionFromHistory(source, work.childSessionId, history);
}

async function settleDelegatedParent(
  work: DelegatedTaskWork,
  result:
    | { outcome: "completed"; output: unknown }
    | { outcome: "failed"; error: { code: string; message: string; name?: string } }
    | { outcome: "cancelled"; reason: string },
  toolCatalog: ToolCatalog,
): Promise<boolean> {
  const token = await settleDelegatedTask(work, result);
  if (!token) return false;
  const recovery = await loadClaimedTurnRecovery(token);
  interactionResponseRunDefaults.dispatch(recovery, toolCatalog);
  return true;
}

async function runDelegatedTask(parentSessionId: string, taskId: string, toolCatalog: ToolCatalog): Promise<void> {
  const work = await loadDelegatedTaskWork(parentSessionId, taskId);
  if (!work) return;
  try {
    await ensureDelegatedChildSession(work);
    const boundary = await latestTurnRecoveryBoundary(work.parentSessionId, work.parentTurnId);
    const capabilities = await renewTurnCapabilities(
      work.parentSessionId,
      boundary.snapshot.execution.providerBinding.id,
      boundary.snapshot.execution.pluginActivations,
    );
    for (const delivery of work.deliveries) {
      const child = await runtimeSession(work.childSessionId).load();
      const turnId = delegatedTurnId(work.childSessionId, delivery.childDeliveryId);
      if (child.view.turns[turnId]?.status === "settled") continue;
      const response = await createAgentRunResponse(
        work.childSessionId,
        [
          {
            id: delegatedMessageId(delivery.childDeliveryId),
            role: "user",
            parts: [{ type: "text", text: delivery.message }],
          },
        ],
        {
          capabilities,
          trigger: "submit-message",
          expectedRevision: child.position,
          requestId: delivery.childDeliveryId,
          generateTitle: false,
        },
        toolCatalog,
      );
      if (response.status === 200) await response.arrayBuffer();
      else if (response.status !== 409) throw new Error(`delegated child admission failed (HTTP ${response.status})`);
      const updated = await runtimeSession(work.childSessionId).load();
      const childTurn = updated.view.turns[turnId];
      if (childTurn?.status !== "settled") return;
      if (childTurn.outcome !== "completed") {
        await settleDelegatedParent(
          work,
          {
            outcome: "failed",
            error: {
              code: "DELEGATED_CHILD_FAILED",
              message: childTurn.error?.message ?? `delegated child Turn ${childTurn.outcome ?? "failed"}`,
            },
          },
          toolCatalog,
        );
        return;
      }
    }
    const latest = (await listMessages(work.childSessionId)).filter((message) => message.role === "assistant").at(-1);
    await settleDelegatedParent(
      work,
      {
        outcome: "completed",
        output: {
          childSessionId: work.childSessionId,
          parts: latest?.content.parts ?? [],
        },
      },
      toolCatalog,
    );
  } catch (error) {
    await settleDelegatedParent(
      work,
      {
        outcome: "failed",
        error: { code: "DELEGATED_TASK_FAILED", message: error instanceof Error ? error.message : String(error) },
      },
      toolCatalog,
    ).catch((settlementError) =>
      logger.error({ err: settlementError, parentSessionId, taskId }, "failed to settle delegated task"),
    );
    throw error;
  }
}

function scheduleDelegatedTask(parentSessionId: string, taskId: string, toolCatalog: ToolCatalog): void {
  const key = `${parentSessionId}\0${taskId}`;
  if (dispatchedDelegatedTasks.has(key)) return;
  const running = Promise.resolve()
    .then(() => runDelegatedTask(parentSessionId, taskId, toolCatalog))
    .catch((error) => logger.error({ err: error, parentSessionId, taskId }, "delegated task execution failed"))
    .finally(() => dispatchedDelegatedTasks.delete(key));
  dispatchedDelegatedTasks.set(key, running);
}

function delegationScheduler(toolCatalog: ToolCatalog): DelegationSchedulerPort {
  return {
    kick: ({ parentSessionId, taskId }) => scheduleDelegatedTask(parentSessionId, taskId, toolCatalog),
    async interrupt({ parentSessionId, taskId, childSessionId }) {
      const child = await getSessionRecord(childSessionId).catch((error) => {
        if (error instanceof NotFoundError) return null;
        throw error;
      });
      if (child) {
        const projection = await runtimeSession(childSessionId).load();
        const activeTurnId = projection.view.session.latestTurnId;
        if (activeTurnId && projection.view.turns[activeTurnId]?.status === "running") {
          await cancelRun(childSessionId, activeTurnId);
        }
      }
      const work = await loadDelegatedTaskWork(parentSessionId, taskId);
      if (!work) return "ended";
      await settleDelegatedParent(work, { outcome: "cancelled", reason: "parent-interrupted" }, toolCatalog);
      return child ? "interrupted" : "idle";
    },
  };
}

export async function reconcileDelegatedTasks(
  toolCatalog: ToolCatalog,
  deps: {
    list(): Promise<Array<{ parentSessionId: string; taskId: string }>>;
    schedule(parentSessionId: string, taskId: string, toolCatalog: ToolCatalog): void;
  } = { list: listRunningDelegatedTasks, schedule: scheduleDelegatedTask },
): Promise<void> {
  for (const task of await deps.list()) {
    deps.schedule(task.parentSessionId, task.taskId, toolCatalog);
  }
}

export function startDelegationReconciler(toolCatalog: ToolCatalog, intervalMs = 1_000): () => void {
  const timer = setInterval(() => {
    void reconcileDelegatedTasks(toolCatalog).catch((error) =>
      logger.error({ err: error }, "delegation reconciliation failed"),
    );
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  return value;
}

function stableDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)))
    .digest("hex");
}

interface ChatMessageMetadata extends Record<string, unknown> {
  runId: string;
  providerId: string;
  model: string;
  responseId: string | null;
  parentResponseId: string | null;
  status: "streaming" | "completed" | "failed" | "cancelled";
  finishReason?: string;
  usage?: UsageTokens;
  historyRevision: number;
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

function serializeMessageContent(message: AnyUIMessage): Message["content"] {
  const metadata =
    message.metadata && typeof message.metadata === "object"
      ? (message.metadata as Record<string, unknown>)
      : undefined;
  return { version: 2, parts: message.parts, ...(metadata ? { metadata } : {}) };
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

export function removeStoredResponseReferences(
  messages: AnyUIMessage[],
  isStoredReference: (part: AnyUIMessage["parts"][number]) => boolean,
): AnyUIMessage[] {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.flatMap((part): AnyUIMessage["parts"] => {
      if (isStoredReference(part)) {
        return [];
      }
      if (!("providerMetadata" in part)) {
        return [part];
      }
      const { providerMetadata: _providerMetadata, ...rest } = part;
      return [rest];
    }),
  }));
}

export function isStoredResponseLineageCurrent(messages: AnyUIMessage[], outputMessageId: string): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "assistant") return message.id === outputMessageId;
  }
  return false;
}

export async function finalizeAfterAgentDisposal<T>(input: {
  dispose: () => Promise<void>;
  finalize: (disposalError: unknown | null) => Promise<T>;
}): Promise<{ finalized: T; disposalError: unknown | null }> {
  let disposalError: unknown | null = null;
  try {
    await input.dispose();
  } catch (error) {
    disposalError = error;
  }
  return { finalized: await input.finalize(disposalError), disposalError };
}

export async function createAgentRunResponse(
  sessionId: string,
  uiMessagesInput: unknown[],
  input: Omit<RunAgentInput, "reasoningEffort">,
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
  const claim = await claimSessionTurn({
    sessionId: session.id,
    requestId: input.requestId,
    expectedRevision: input.expectedRevision,
    operation,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(deliveryParts ? { parts: deliveryParts } : {}),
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
  const modelUiMessages = persistedMessagesToModelUiMessages(await listMessages(session.id));
  const latestUser = [...modelUiMessages].reverse().find((message) => message.role === "user");
  const firstUser = modelUiMessages.find((message) => message.role === "user");
  const titleSourceText = firstUser ? textFromUiMessage(firstUser) : "";
  const shouldGenerateTitle =
    input.generateTitle === true &&
    (operation === "submit-message" || operation === "edit-message") &&
    titleSourceText.length > 0;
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
  const frozenSkills = input.capabilities.skills.map(({ id, name, description }) => ({ id, name, description }));
  const recoverySnapshot = {
    schemaVersion: 1,
    execution: {
      operation:
        operation === "regenerate-message"
          ? "regenerate"
          : operation === "interaction-response"
            ? "interaction-response"
            : "delivery",
      reasoningEffort: input.reasoningEffort,
      authorizationMode,
      pluginActivations: input.capabilities.plugins.plugins.map(({ activation }) => activation),
      skills: frozenSkills,
      generateTitle: input.generateTitle === true,
      activeSkillName: latestUser ? activatedSkillNameFromParts(latestUser.parts) : null,
      clientCapabilities: input.capabilities.client,
      instructions: null,
      providerBinding: providerResumeBinding(provider),
    },
  } as const;
  const modelRunSettings = trackModelRunSettings(claim.modelRunSettings);
  const activeSkillName = latestUser ? activatedSkillNameFromParts(latestUser.parts) : null;
  const delegation = createSessionDelegationPort(
    { sessionId: session.id, turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) },
    delegationScheduler(toolCatalog),
  );
  let host: CloudKernelHost | undefined;
  let driver: SessionKernelDriver | undefined;
  let terminalized = false;

  const uiStream = createUIMessageStream<AnyUIMessage>({
    originalMessages: modelUiMessages,
    generateId: () => runId,
    execute: async ({ writer }) => {
      writer.write({
        type: "start",
        messageId: runId,
        messageMetadata: {
          runId,
          providerId: provider.id,
          model: provider.model,
          responseId: null,
          parentResponseId: null,
          status: "streaming",
          historyRevision: claim.historyRevision,
        } satisfies ChatMessageMetadata,
      });
      try {
        host = await CloudKernelHost.create({
          session: runtimeSession(session.id),
          lease: leaseToken,
          provider,
          capabilities: input.capabilities,
          authorizationMode,
          modelRunSettings,
          pluginSnapshot,
          instructionInput: loadInstructionContext(input.capabilities.memories),
          activeSkillName,
          permissionHistory: modelUiMessages,
          loadedToolNames: restoreToolLoadout(modelUiMessages),
          delegation,
          toolCatalog,
          signal: runSignal,
          originalMessages: modelUiMessages,
          assistantMessageId: runId,
          workspaceGeneration: claim.workspaceGeneration,
          ...(shouldGenerateTitle
            ? {
                conversationTitle: {
                  userText: titleSourceText,
                  emit: (part) => writer.write(part),
                },
              }
            : {}),
          mergeModelStream: (stream) => writer.merge(stream),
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
          ...(execution.resume
            ? {
                expectedContextGeneration: {
                  instructionDigest: execution.resume.boundary.instructionDigest,
                  toolCatalogDigest: execution.resume.boundary.toolCatalogDigest,
                  workspaceDigest: execution.resume.boundary.workspaceDigest,
                  compactorVersion: execution.resume.boundary.compactorVersion,
                  remoteBinding: execution.resume.boundary.remoteBinding,
                },
              }
            : {}),
          persistModelRunBoundary: ({ stepIndex, modelRunId, binding }) =>
            persistTurnRecoveryBoundary(leaseToken, {
              sessionId: session.id,
              ...binding,
              stepIndex,
              modelRunId,
              snapshot: recoverySnapshot,
            }).then(() => undefined),
        });
        const recoveryBinding = await host.recoveryBinding();
        await persistTurnRecoveryBoundary(leaseToken, {
          sessionId: session.id,
          ...recoveryBinding,
          snapshot: recoverySnapshot,
        });
        driver = new SessionKernelDriver(runtimeSession(session.id), host);
        const result = await driver.run(runSignal);
        const waiting =
          result.action.type === "wait-interaction" ||
          result.action.type === "wait-client" ||
          result.action.type === "wait-execution";
        await settlePhysicalTurnAttempt(leaseToken, { status: waiting ? "waiting" : "completed" });
        terminalized = true;
        const projection = await runtimeSession(session.id).load();
        const latestRun = Object.values(projection.view.modelRuns)
          .filter((candidate) => "turnId" in candidate.owner && candidate.owner.turnId === runId)
          .sort((left, right) => right.introducedAt - left.introducedAt)[0];
        writer.setOutcome({ status: "completed" });
        writer.write({
          type: "finish",
          finishReason:
            latestRun?.finishReason === "stop" ||
            latestRun?.finishReason === "length" ||
            latestRun?.finishReason === "content-filter" ||
            latestRun?.finishReason === "tool-calls" ||
            latestRun?.finishReason === "error" ||
            latestRun?.finishReason === "other"
              ? latestRun.finishReason
              : waiting
                ? "tool-calls"
                : "stop",
          messageMetadata: {
            runId,
            providerId: provider.id,
            model: provider.model,
            responseId: latestRun?.generationId ?? null,
            parentResponseId: null,
            status: waiting ? "streaming" : "completed",
            startedAt: claim.startedAt,
            ...(waiting ? {} : { completedAt: new Date().toISOString() }),
            historyRevision: claim.historyRevision,
            finishReason: latestRun?.finishReason,
          } satisfies ChatMessageMetadata,
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        const abortKind = runAbortKind(runSignal);
        if (driver) {
          if (abortKind === "user-cancelled") await driver.cancel(runId, "user-cancelled").catch(() => undefined);
          else if (abortKind !== "ownership-lost")
            await driver
              .fail(runId, { code: "RUNTIME_ERROR", message: failure.message, name: failure.name })
              .catch(() => undefined);
          if (abortKind !== "ownership-lost") {
            await settlePhysicalTurnAttempt(
              leaseToken,
              abortKind === "user-cancelled" ? { status: "cancelled" } : { status: "failed", error: failure },
            ).catch(() => undefined);
          }
        } else if (abortKind !== "ownership-lost") {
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
        await host?.[Symbol.asyncDispose]();
        modelRunSettings.close();
        await releaseRun(leaseToken).catch((error) => logger.error({ err: error, runId }, "lease release failed"));
        if (terminalized) {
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
        await settlePhysicalTurnAttempt(leaseToken, { status: "failed", error }).catch(() => undefined);
        await releaseRun(leaseToken).catch(() => undefined);
      }
    })
    .catch((error) => logger.error({ err: error }, "Kernel UI stream consumption failed"))
    .finally(() => releaseActiveRunStream(liveStream));
  return response;
}

async function dispatchQueuedAgentRun(previous: ClaimedAgentRunExecution): Promise<void> {
  const claim = await claimQueuedSessionTurn(previous.session.id);
  if (!claim) return;
  try {
    const sameProvider =
      previous.provider.id === claim.session.providerId && previous.provider.model === claim.session.model;
    const pluginActivations = previous.input.capabilities.plugins.plugins.map(({ activation }) => activation);
    const renewed = sameProvider
      ? previous.input.capabilities
      : await renewTurnCapabilities(claim.session.id, claim.session.providerId, pluginActivations);
    const capabilities: TurnCapabilities = {
      ...renewed,
      ...(previous.input.capabilities.client ? { client: previous.input.capabilities.client } : {}),
    };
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
        generateTitle: false,
      },
      toolCatalog: previous.toolCatalog,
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
  return resumeActiveRunStream(sessionId, active.id) ?? detachedActiveRunResponse(active.id, 204, active.attemptEpoch);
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
    const ownerSessionId = await delegationCapabilityOwnerSessionId(boundary.sessionId);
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
  recovery: Extract<OrphanedTurnRecovery, { state: "claimed" }>,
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
    const provider = capabilities.provider;
    if (!run || run.sessionId !== boundary.sessionId) {
      throw new Error("turn recovery run no longer matches its recovery boundary");
    }
    if (stableDigest(providerResumeBinding(provider)) !== stableDigest(execution.providerBinding)) {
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
        modelRunSettings: recovery.modelRunSettings,
        historyRevision: boundary.historyRevision,
        workspaceGeneration: run.workspaceGeneration,
        streaming: true,
      },
      operation: resumedOperation,
      input: {
        reasoningEffort: execution.reasoningEffort as ReasoningEffort,
        capabilities,
        trigger: execution.operation === "regenerate" ? "regenerate-message" : "submit-message",
        expectedRevision: boundary.historyRevision,
        requestId: `recovery-${token.runId}-${token.attemptEpoch.toString()}`,
        generateTitle: execution.generateTitle,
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
