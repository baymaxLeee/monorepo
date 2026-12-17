import {
  chatDataPartSchemas,
  chatMessageMetadataSchema,
  TurnPreparationRejectedError,
  SessionUIStream,
  AgentTreeController,
  createSessionRuntime,
  resolveContextWindow,
  resolveTurnPluginSnapshot,
  type Principal,
  type ResponseValue,
} from "@repo/runtime-core";
import { createUIMessageStream, type UIMessage, safeValidateUIMessages } from "ai";

import { RequestError } from "../../errors.js";
import { publishModelRunSettings, trackModelRunSettings } from "../../model-run-settings.js";
import type { Sessions } from "../../session-runtime.js";
import {
  activatedSkillNameFromParts,
  authorizedUserFilePart,
  sessionFileIdFromUrl,
  sessionFileUrl,
} from "../context/file-parts.js";
import {
  activeRunStreamResponse,
  duplicateActiveRunResponse,
  registerActiveRunStream,
  releaseActiveRunStream,
} from "../streams/live.js";
import type { DelegationToolContext } from "../tools/context.js";
import { matchesModel } from "./capabilities.js";
import type { TurnCapabilities } from "./capabilities.js";
import type { Delegations, RunControllers, AttemptStore, AgentRunOperation, ClaimedSessionTurn } from "./ports.js";
import { createRunQueries } from "./queries.js";
import {
  createRecovery,
  providerResumeBinding,
  cloudRecoverySnapshot,
  type ClaimedAgentRunExecution,
} from "./recovery.js";
import { createSteering } from "./steering.js";
import type { TurnHost } from "./turn-host.js";

export interface RunAgentInput {
  /** Frozen upper-host capabilities for exactly this admitted Turn. */
  capabilities: TurnCapabilities;
  trigger: "submit-message" | "regenerate-message";
  messageId?: string;
  expectedRevision: number;
  requestId: string;
}

type AnyUIMessage = UIMessage<unknown, any, any>;

export interface InteractionResponseRunDependencies {
  submit: Sessions["submitSessionInteractionResponse"];
  wake(sessionId: string, turnHost: TurnHost): Promise<void>;
}

export type Runs = ReturnType<typeof createRuns>;
export function createRuns(
  sessions: Sessions,
  attempts: AttemptStore,
  controllers: RunControllers,
  delegations: Delegations,
) {
  const {
    getSessionRecord,
    openDelegatedSession,
    deleteSession,
    findStoredChild,
    readForkHistory,
    runtimeSession,
    submitSessionInteractionResponse,
    getSessionAttachment,
  } = sessions;
  const { canvasTurnActor, delegationRootSessionId, listDelegatedTaskWork, delegatedParent, delegatedTreeStream } =
    delegations;
  const { abortRun, cancelRun, registerRunController, releaseRun } = controllers;
  const {
    listPendingSessions,
    currentModelRunSettings,
    bootCloudTurn,
    claimSessionTurn,
    latestTurnRecoveryBoundary,
    persistAgentRunPluginSnapshot,
    persistTurnRecoveryBoundary,
    readAgentRunPluginSnapshot,
  } = attempts;
  const { wakeSessionTurn, resumeClaimedAgentRun, closeClaimOnError } = createRecovery(
    sessions,
    attempts,
    controllers,
    delegations,
    startClaimedAgentRun,
    track,
  );
  const interactionResponseRunDefaults: InteractionResponseRunDependencies = {
    submit: submitSessionInteractionResponse,
    wake: wakeCloudSession,
  };

  async function createInteractionResponse(
    sessionId: string,
    command: {
      interactionId: string;
      subjectRevision: number;
      idempotencyKey: string;
      value?: ResponseValue;
    },
    responder: { principal: Principal; channel: string },
    turnHost: TurnHost,
    deps: InteractionResponseRunDependencies = interactionResponseRunDefaults,
  ) {
    const { wake, ...result } = await deps.submit(sessionId, command, responder);
    // Once committed, the journal is authoritative even if this process exits.
    // The same fenced path also handles the orphan scan and regular wakes.
    if (wake)
      await deps
        .wake(sessionId, turnHost)
        .catch((error) => turnHost.logger.error({ err: error, sessionId }, "Session wake after response failed"));
    return result;
  }

  async function wakeCloudSession(sessionId: string, turnHost: TurnHost, inherited?: TurnCapabilities) {
    if (draining.has(turnHost)) return;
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
      (turnId) => wakeSessionTurn(turnId, turnHost),
    );
    if (boot) await launchAdmittedTurn(boot.claim, boot.prepared.capabilities, turnHost);

    async function authorize(selected: Parameters<typeof matchesModel>[1]) {
      if (inherited && matchesModel(inherited.provider, selected)) return inherited;
      const parent = await delegatedParent(sessionId);
      const source = parent?.sessionId ?? sessionId;
      const turnId = (await runtimeSession(source).load()).view.session.latestTurnId;
      if (!turnId) throw new TurnPreparationRejectedError("Queued Turn has no capability source");
      const boundary = await latestTurnRecoveryBoundary(source, turnId);
      const root = await delegationRootSessionId(sessionId);
      const renewed = await turnHost.renew(
        root,
        selected.providerId,
        undefined,
        await canvasTurnActor(root, source, turnId),
      );
      if (!matchesModel(renewed.provider, selected))
        throw new TurnPreparationRejectedError("Queued provider differs from Session settings");
      const client = inherited?.client ?? (!parent ? boundary.snapshot.execution.clientCapabilities : undefined);
      return client ? { ...renewed, client } : renewed;
    }
  }

  // The UI reader may disconnect long before the producer has released its lease.
  const producers = new WeakMap<TurnHost, Set<Promise<void>>>();
  const draining = new WeakSet<TurnHost>();
  const agentTrees = new WeakMap<TurnHost, AgentTreeController<DelegationToolContext>>();

  function track(turnHost: TurnHost, producer: Promise<void>) {
    let active = producers.get(turnHost);
    if (!active) {
      active = new Set();
      producers.set(turnHost, active);
    }
    active.add(producer);
    const finished = () => active.delete(producer);
    void producer.then(finished, finished);
  }
  function cloudAgentTree(turnHost: TurnHost) {
    const existing = agentTrees.get(turnHost);
    if (existing) return existing;
    const controller = new AgentTreeController<DelegationToolContext>({
      open: runtimeSession,
      parentOf: delegatedParent,
      openChild: openDelegatedSession,
      readForkHistory,
      wake: (id) => wakeCloudSession(id, turnHost),
      findChild: findStoredChild,
      cancelTurn: async (id, turnId) => {
        await cancelRun(id, turnId);
      },
      onError: (error, work) => turnHost.logger.error({ err: error, ...work }, "agent tree reconciliation failed"),
    });
    agentTrees.set(turnHost, controller);
    return controller;
  }

  function scheduleDelegatedTask(parentSessionId: string, taskId: string, turnHost: TurnHost) {
    cloudAgentTree(turnHost).schedule(parentSessionId, taskId);
  }

  async function reconcileDelegatedTasks(
    turnHost: TurnHost,
    deps: {
      list(): Promise<Array<{ parentSessionId: string; taskId: string }>>;
      schedule?(parentSessionId: string, taskId: string, turnHost: TurnHost): void;
    } = { list: listDelegatedTaskWork },
  ): Promise<void> {
    for (const task of await deps.list()) {
      (deps.schedule ?? scheduleDelegatedTask)(task.parentSessionId, task.taskId, turnHost);
    }
  }

  async function wakePendingSessions(turnHost: TurnHost) {
    const sessions = await listPendingSessions();
    await Promise.all(
      sessions.map(({ id }) =>
        wakeCloudSession(id, turnHost).catch((error) =>
          turnHost.logger.error({ err: error, sessionId: id }, "Session wake failed"),
        ),
      ),
    );
    await reconcileDelegatedTasks(turnHost);
  }

  async function closeSessionRunners(turnHost: TurnHost): Promise<void> {
    draining.add(turnHost);
    const tree = agentTrees.get(turnHost);
    try {
      await tree?.close();
    } finally {
      const active = producers.get(turnHost);
      while (active?.size) await Promise.allSettled(active);
      agentTrees.delete(turnHost);
      producers.delete(turnHost);
    }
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

  async function createAgentRunResponse(
    sessionId: string,
    uiMessagesInput: unknown[],
    input: RunAgentInput & Pick<Parameters<typeof claimSessionTurn>[0], "principal" | "source">,
    turnHost: TurnHost,
  ): Promise<Response> {
    if ((input.capabilities.provider.providerKind ?? "chat") !== "chat") {
      throw new RequestError("selected provider is not a chat model provider");
    }

    const session = await getSessionRecord(sessionId);
    const validated = await safeValidateUIMessages<AnyUIMessage>({
      messages: uiMessagesInput,
      metadataSchema: chatMessageMetadataSchema.optional(),
      dataSchemas: chatDataPartSchemas,
    });
    if (!validated.success) throw new RequestError("invalid UI message");
    const latestMessage = validated.data.at(-1);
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
        submittedUser.parts.map((part) =>
          part.type === "file" ? authorizedUserFilePart(session.id, part, getSessionAttachment) : part,
        ),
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
      provider: await turnHost.resolveProvider(
        sessionId,
        session,
        input.capabilities.provider,
        undefined,
        input.principal?.id,
      ),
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
    const liveStream = await launchAdmittedTurn(claim, capabilities, turnHost);
    const response = activeRunStreamResponse(liveStream);
    response.headers.set("x-agent-run-started-at", claim.startedAt);
    return response;
  }

  /** The producer runs independently of HTTP readers, including on a wake with no subscriber. */
  function startClaimedAgentRun(execution: ClaimedAgentRunExecution) {
    const { claim, capabilities, turnHost, signal: runSignal } = execution;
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
        });
        const runtime = createSessionRuntime({
          session: kernelSession,
          owner,
          readExecPolicyRules: () => cloudAgentTree(turnHost).readExecPolicyRules(session.id),
          stream,
          open: async ({ processes, resources, initial }) => {
            const modelRunSettings = trackModelRunSettings(claim.modelRunSettings);
            resources.defer(() => modelRunSettings.close());
            modelRunSettings.subscribe((settings) =>
              writer.write(SessionUIStream.settingsChunk(settings, "next-step")),
            );
            const frozenPlugins = await readAgentRunPluginSnapshot(leaseToken);
            const resolvedPlugins = await resolveTurnPluginSnapshot(
              frozenPlugins,
              capabilities.plugins.plugins.map(({ activation }) => activation),
              async () => capabilities.plugins,
            );
            const pluginSnapshot = turnHost.authorizeTurn(resolvedPlugins, leaseToken);
            if (!frozenPlugins) await persistAgentRunPluginSnapshot(leaseToken, pluginSnapshot);
            const delegation = cloudAgentTree(turnHost).tools(
              { sessionId: session.id, turnId: runId, attemptEpoch: Number(leaseToken.attemptEpoch) },
              kernelSession,
              (id) => wakeCloudSession(id, turnHost, capabilities),
            );
            publishModelRunSettings(await currentModelRunSettings(leaseToken));
            return turnHost.open({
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
              activeSkillName,
              delegation,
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
          reportError: (error) => turnHost.logger.error({ err: error, runId }, "Turn host cleanup failed"),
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
        await wakeCloudSession(session.id, turnHost, capabilities).catch((error) =>
          turnHost.logger.error({ err: error, sessionId: session.id, runId }, "queued Session Turn dispatch failed"),
        );
      },
      onError: describeStreamError,
    });
    const liveStream = registerActiveRunStream(session.id, runId, leaseToken.attemptEpoch, turnHost.logger);
    track(
      turnHost,
      liveStream
        .consume(uiStream, (error) => {
          abortRun(leaseToken, error);
        })
        .catch((error) => turnHost.logger.error({ err: error }, "Kernel UI stream consumption failed"))
        .finally(() => releaseActiveRunStream(liveStream)),
    );
    return liveStream;
  }

  async function launchAdmittedTurn(claim: ClaimedSessionTurn, capabilities: TurnCapabilities, turnHost: TurnHost) {
    try {
      return startClaimedAgentRun({ claim, capabilities, signal: registerRunController(claim.token), turnHost });
    } catch (error) {
      await closeClaimOnError(claim.token, error);
      throw error;
    }
  }

  return {
    ...createSteering(sessions),
    ...createRunQueries(sessions, attempts),
    createInteractionResponse,
    wakeCloudSession,
    reconcileDelegatedTasks,
    wakePendingSessions,
    closeSessionRunners,
    createAgentRunResponse,
    wakeSessionTurn,
    resumeClaimedAgentRun,
    cancelRun,
    delegatedTreeStream,
    delegationRootSessionId,
  };
}
