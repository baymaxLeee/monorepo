import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  interactionResponseIdentity,
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  RuntimeInteractionResponseStaleError,
  SessionKernel,
  StoredRuntimeSession,
  type AuthorizationMode,
  type ConsumedDelivery,
  type ResponseValue,
  type RuntimeTurnAttemptRecord,
  type SessionView,
} from "@repo/agent-runtime";
import type { UIMessage } from "ai";
import { and, desc, eq } from "drizzle-orm";

import type { ReasoningEffort } from "#runtime/provider-model";

import { storageClient } from "../infrastructure/clients/storage.js";
import { getDb } from "../infrastructure/persistence/index.js";
import {
  sessionModelRuns,
  sessionSettings,
  sessionTurnAttempts,
  sessionTurnLeases,
  sessionTurns,
  sessions,
} from "../infrastructure/persistence/schema.js";
import { PostgresRuntimeSessionJournal } from "../infrastructure/persistence/session-journal.js";
import { sessionFileUrl } from "./agent/context/file-parts.js";
import { coordinateCloudWorkspaceUserEdit } from "./cloud-workspace-edit.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { assertEditableFileSize } from "./file-edit-limits.js";
import {
  getSessionFile,
  listSessionFiles,
  releaseSessionFileClaims,
  saveSessionFile,
  type SessionFile,
} from "./session-files.js";
import { ATTACHMENT_ROOT } from "./workspace-paths.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

const journal = new PostgresRuntimeSessionJournal();

export interface SessionRecord {
  id: string;
  status: string;
  nextCommitPosition: number;
  currentSettingsRevision: bigint;
  selectedTurnId: string | null;
  createdAt: Date;
  updatedAt: Date;
  endedAt: Date | null;
  providerId: string;
  model: string;
  reasoningEffort: string;
  authorizationMode: string;
}

export interface Session {
  id: string;
  model: string;
  provider_id: string;
  reasoning_effort: ReasoningEffort;
  authorization_mode: AuthorizationMode;
  created_at: string;
  updated_at: string;
  revision: number;
  selected_message_id: string | null;
}

export interface Message {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "system";
  content: { version: 2; parts: AnyUIMessage["parts"]; metadata?: Record<string, unknown> };
  status: "ok" | "streaming" | "failed";
  parent_message_id: string | null;
  branch_index: number;
  created_at: string;
}

export interface MessageBranchCandidate {
  message_id: string;
  leaf_message_id: string;
  role: Message["role"];
  created_at: string;
}

export interface MessageBranchGroup {
  parent_message_id: string | null;
  selected_message_id: string;
  candidates: MessageBranchCandidate[];
}

export interface HistoryPage {
  history_cursor: string | null;
  messages: Message[];
  branches: MessageBranchGroup[];
}

export interface SessionDetail extends Session, HistoryPage {
  attachments: SessionFile[];
  active_run_id: string | null;
  active_attempt_epoch: string | null;
  latest_run_id: string | null;
  interaction_bindings: InteractionPresentationBinding[];
}

export interface InteractionPresentationBinding {
  assistant_message_id: string;
  tool_call_id: string;
  interaction_id: string;
  subject_revision: number;
  idempotency_key: string;
  status: "open" | "settled";
  approval_options?: {
    accept_option_id: string;
    decline_option_id: string;
  };
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function deterministicSessionId(requestId: string): string {
  return createHash("sha256").update(`runtime-session:${requestId}`).digest("hex").slice(0, 12);
}

export function runtimeSession(sessionId: string): StoredRuntimeSession {
  return new StoredRuntimeSession(sessionId, journal);
}

export async function getSessionRecord(sessionId: string): Promise<SessionRecord> {
  const [row] = await getDb()
    .select({ session: sessions, settings: sessionSettings })
    .from(sessions)
    .innerJoin(
      sessionSettings,
      and(eq(sessionSettings.sessionId, sessions.id), eq(sessionSettings.revision, sessions.currentSettingsRevision)),
    )
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row) throw new NotFoundError(`session ${sessionId} not found`);
  return {
    ...row.session,
    providerId: row.settings.providerId,
    model: row.settings.model,
    reasoningEffort: row.settings.reasoningEffort ?? "medium",
    authorizationMode: row.settings.authorizationMode,
  };
}

function toSession(row: SessionRecord): Session {
  return {
    id: row.id,
    model: row.model,
    provider_id: row.providerId,
    reasoning_effort: row.reasoningEffort as ReasoningEffort,
    authorization_mode: row.authorizationMode as AuthorizationMode,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    revision: row.nextCommitPosition,
    selected_message_id: row.selectedTurnId,
  };
}

/** Product transport wrapper over the shared Runtime presentation projection. */
export async function projectSessionUiMessages(
  sessionId: string,
  view: SessionView,
  providers?: ReadonlyMap<number, string>,
): Promise<AnyUIMessage[]> {
  return projectSessionUIMessages(view, {
    providerForRevision: (revision) => providers?.get(revision),
    resolveUserFileUrl: (part) => (part.ref === undefined ? undefined : sessionFileUrl(sessionId, part.ref)),
  });
}

export function projectInteractionBindings(sessionId: string, view: SessionView): InteractionPresentationBinding[] {
  return projectSessionInteractionBindings(sessionId, view).map((binding) => ({
    assistant_message_id: binding.assistantMessageId,
    tool_call_id: binding.toolCallId,
    interaction_id: binding.interactionId,
    subject_revision: binding.subjectRevision,
    idempotency_key: binding.idempotencyKey,
    status: binding.status,
    ...(binding.approvalOptions === undefined
      ? {}
      : {
          approval_options: {
            accept_option_id: binding.approvalOptions.acceptOptionId,
            decline_option_id: binding.approvalOptions.declineOptionId,
          },
        }),
  }));
}

function interactionTurnId(view: SessionView, interactionId: string): string | undefined {
  const interaction = view.interactions[interactionId];
  if (interaction === undefined) return undefined;
  if ("turnId" in interaction.subject) return interaction.subject.turnId;
  if (!("callId" in interaction.subject)) return undefined;
  const call = view.calls[interaction.subject.callId];
  if (call === undefined || !("modelRunId" in call.owner)) return undefined;
  const modelRun = view.modelRuns[call.owner.modelRunId];
  return modelRun !== undefined && "turnId" in modelRun.owner ? modelRun.owner.turnId : undefined;
}

export async function admitSessionInteractionResponse(input: {
  session: StoredRuntimeSession;
  command: {
    interactionId: string;
    subjectRevision: number;
    idempotencyKey: string;
    value?: ResponseValue;
  };
  delivery: {
    principal: { id: string; type: "user" };
    source: { channel: string };
  };
  createAttempt(input: {
    turnId: string;
    position: number;
  }): Promise<RuntimeTurnAttemptRecord> | RuntimeTurnAttemptRecord;
}) {
  const before = await input.session.load();
  const turnId = interactionTurnId(before.view, input.command.interactionId);
  if (turnId === undefined) {
    throw new RuntimeInteractionResponseStaleError(input.command.interactionId, input.command.subjectRevision);
  }
  const attempt = await input.createAttempt({ turnId, position: before.position });
  const result = await input.session.respondToInteractionWithTurnAttempt(
    input.command,
    input.delivery,
    attempt,
    attempt.startedAt,
  );
  const projection = "projection" in result ? result.projection : await input.session.load();
  const identity = interactionResponseIdentity(projection.sessionId, input.command);
  const response = projection.view.responses[identity.responseId];
  if (response === undefined) throw new Error("Interaction response commit did not project a response");
  return {
    admitted: result.type === "committed",
    outcome: response.outcome ?? response.status,
    response_id: response.responseId,
    revision: projection.position,
    token: {
      sessionId: projection.sessionId,
      runId: attempt.turnId,
      attemptEpoch: BigInt(attempt.attemptEpoch),
    },
  };
}

export async function submitSessionInteractionResponse(
  sessionId: string,
  command: {
    interactionId: string;
    subjectRevision: number;
    idempotencyKey: string;
    value?: ResponseValue;
  },
  responder: { principalId: string; channel: string },
) {
  await getSessionRecord(sessionId);
  const session = runtimeSession(sessionId);
  let result: Awaited<ReturnType<typeof admitSessionInteractionResponse>>;
  try {
    result = await admitSessionInteractionResponse({
      session,
      command,
      delivery: {
        principal: { id: responder.principalId, type: "user" },
        source: { channel: responder.channel },
      },
      createAttempt: async ({ turnId, position }) => {
        const [latest] = await getDb()
          .select()
          .from(sessionTurnAttempts)
          .where(and(eq(sessionTurnAttempts.sessionId, sessionId), eq(sessionTurnAttempts.turnId, turnId)))
          .orderBy(desc(sessionTurnAttempts.attemptEpoch))
          .limit(1);
        if (latest === undefined) throw new Error(`Session Turn ${turnId} has no physical attempt`);
        const attemptEpoch = latest.attemptEpoch + 1n;
        return {
          turnId,
          attemptEpoch: Number(attemptEpoch),
          operation: "interaction-response",
          ownerToken: randomUUID(),
          historyRevision: position,
          settingsRevision: Number(latest.nextSettingsRevision),
          nextSettingsRevision: Number(latest.nextSettingsRevision),
          workspaceGeneration: (BigInt(latest.workspaceGeneration) + 1n).toString(),
          status: "running",
          startedAt: new Date().toISOString(),
        };
      },
    });
  } catch (error) {
    if (error instanceof RuntimeInteractionResponseStaleError) {
      throw new ConflictError("Interaction response revision is stale", "interaction_response_stale", {
        interaction_id: command.interactionId,
        subject_revision: command.subjectRevision,
      });
    }
    throw error;
  }
  if (result.admitted) return result;
  const [existing] = await getDb()
    .select({ attemptEpoch: sessionTurnAttempts.attemptEpoch })
    .from(sessionTurnAttempts)
    .where(
      and(
        eq(sessionTurnAttempts.sessionId, sessionId),
        eq(sessionTurnAttempts.turnId, result.token.runId),
        eq(sessionTurnAttempts.operation, "interaction-response"),
      ),
    )
    .orderBy(desc(sessionTurnAttempts.attemptEpoch))
    .limit(1);
  if (!existing) throw new Error("Replayed Interaction response has no physical attempt");
  return { ...result, token: { ...result.token, attemptEpoch: existing.attemptEpoch } };
}

export async function listMessages(sessionId: string, snapshot?: SessionView): Promise<Message[]> {
  const view = snapshot ?? (await runtimeSession(sessionId).load()).view;
  const settings = await getDb()
    .select({ revision: sessionSettings.revision, providerId: sessionSettings.providerId })
    .from(sessionSettings)
    .where(eq(sessionSettings.sessionId, sessionId));
  const ui = await projectSessionUiMessages(
    sessionId,
    view,
    new Map(settings.map((row) => [Number(row.revision), row.providerId])),
  );
  const result: Message[] = [];
  let parent: string | null = null;
  for (const message of ui) {
    const turn = view.turns[message.id];
    const delivery = view.deliveries[message.id];
    const importedBy =
      turn === undefined && delivery === undefined
        ? Object.values(view.deliveries).find((candidate) =>
            candidate.history?.some((entry) => entry.id === message.id),
          )
        : undefined;
    const status: Message["status"] =
      turn === undefined
        ? "ok"
        : turn.status === "running"
          ? "streaming"
          : turn.outcome === "completed"
            ? "ok"
            : "failed";
    const createdAt = turn?.startedAt ?? delivery?.startedAt ?? importedBy?.startedAt ?? new Date(0).toISOString();
    result.push({
      id: message.id,
      session_id: sessionId,
      role: message.role,
      content: {
        version: 2,
        parts: message.parts,
        ...(message.metadata !== undefined && { metadata: message.metadata as Record<string, unknown> }),
      },
      status,
      parent_message_id: parent,
      branch_index: 0,
      created_at: new Date(createdAt).toISOString(),
    });
    parent = message.id;
  }
  return result;
}

export async function getSession(sessionId: string): Promise<SessionDetail> {
  const [row, projection, attachments, activeLease, latestTurn, latestAttempt] = await Promise.all([
    getSessionRecord(sessionId),
    runtimeSession(sessionId).load(),
    listSessionFiles({ sessionId }, getDb(), ATTACHMENT_ROOT),
    getDb().select().from(sessionTurnLeases).where(eq(sessionTurnLeases.sessionId, sessionId)).limit(1),
    getDb()
      .select({ id: sessionTurns.id })
      .from(sessionTurns)
      .where(eq(sessionTurns.sessionId, sessionId))
      .orderBy(desc(sessionTurns.introducedPosition))
      .limit(1),
    getDb()
      .select({ turnId: sessionTurnAttempts.turnId, attemptEpoch: sessionTurnAttempts.attemptEpoch })
      .from(sessionTurnAttempts)
      .where(eq(sessionTurnAttempts.sessionId, sessionId))
      .orderBy(desc(sessionTurnAttempts.startedAt))
      .limit(1),
  ]);
  const messages = await listMessages(sessionId, projection.view);
  const activeTurn = projection.view.session.latestTurnId
    ? projection.view.turns[projection.view.session.latestTurnId]
    : undefined;
  const active = activeTurn?.status === "running" ? activeTurn.turnId : null;
  const attempt = latestAttempt[0]?.turnId === active ? latestAttempt[0] : null;
  return {
    ...toSession(row),
    revision: projection.position,
    messages,
    branches: [],
    history_cursor: null,
    attachments,
    active_run_id: activeLease[0]?.turnId ?? active,
    active_attempt_epoch: activeLease[0]?.attemptEpoch.toString() ?? attempt?.attemptEpoch.toString() ?? null,
    latest_run_id: latestTurn[0]?.id ?? null,
    interaction_bindings: projectInteractionBindings(sessionId, projection.view),
  };
}

export async function createSession(input: {
  request_id: string;
  provider_id: string;
  model: string;
  reasoning_effort?: ReasoningEffort | null;
  authorization_mode?: AuthorizationMode | null;
}): Promise<Session> {
  const sessionId = deterministicSessionId(input.request_id);
  await journal.createSession({
    sessionId,
    settings: {
      providerId: input.provider_id,
      model: input.model,
      reasoningEffort: input.reasoning_effort ?? "medium",
      authorizationMode: input.authorization_mode ?? "ask-for-approval",
    },
  });
  return toSession(await getSessionRecord(sessionId));
}

type ImportedPart = NonNullable<NonNullable<ConsumedDelivery["history"]>[number]["parts"]>[number];

function importedParts(message: Message): ImportedPart[] {
  return message.content.parts.flatMap((part): ImportedPart[] => {
    if (part.type === "step-start") return [part];
    if (part.type === "text") return [{ type: "text" as const, text: part.text }];
    if (part.type === "file") {
      return [
        {
          type: "file" as const,
          mediaType: part.mediaType,
          ...(part.filename ? { filename: part.filename } : {}),
          ...(part.url.startsWith("http://") || part.url.startsWith("https://")
            ? { url: part.url }
            : { unavailable: true as const }),
        },
      ];
    }
    if (!("toolCallId" in part)) return [];
    const value = part as unknown as Record<string, unknown>;
    const name =
      typeof value.toolName === "string"
        ? value.toolName
        : typeof value.type === "string" && value.type.startsWith("tool-")
          ? value.type.slice(5)
          : "tool";
    if (value.state === "output-available") {
      return [{ type: "tool", name, input: value.input as never, output: value.output as never }];
    }
    if (value.state === "output-error" || value.state === "output-denied") {
      return [{ type: "tool", name, input: value.input as never, error: String(value.errorText ?? "failed") }];
    }
    return [];
  });
}

/** Greenfield Session fork: import the selected transcript once into the child
 * Session journal. It does not copy Calls, Interactions, Attempts or Effects. */
export async function forkSessionFromHistory(
  source: SessionRecord,
  targetSessionId: string,
  history: Message[],
): Promise<void> {
  await journal.createSession({
    sessionId: targetSessionId,
    settings: {
      providerId: source.providerId,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      authorizationMode: source.authorizationMode as AuthorizationMode,
    },
  });
  const session = runtimeSession(targetSessionId);
  const turnId = `fork:${targetSessionId}`;
  const deliveryId = `fork-delivery:${targetSessionId}`;
  await session.transition({ at: new Date().toISOString(), commitId: `${turnId}:imported` }, (view) =>
    SessionKernel.admitTurn(view, {
      turnId,
      delivery: {
        deliveryId,
        principal: { id: "conversation-user", type: "user" },
        source: { channel: "fork" },
        history: history.map((message) => ({
          id: message.id,
          role: message.role === "assistant" ? "assistant" : "user",
          text: textFromParts(message.content.parts),
          parts: importedParts(message),
          ...(message.role === "assistant" && {
            metadata: { fork: { conversationId: source.id, messageId: message.id } },
          }),
        })),
        parts: [],
      },
    }),
  );
  await session.transition({ at: new Date().toISOString(), commitId: `${turnId}:completed` }, (view) =>
    SessionKernel.completeTurn(view, turnId),
  );
}

function textFromParts(parts: AnyUIMessage["parts"]): string {
  return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

async function updateSessionSettings(
  sessionId: string,
  patch: Partial<Pick<SessionRecord, "providerId" | "model" | "reasoningEffort" | "authorizationMode">>,
): Promise<Session> {
  const current = await getSessionRecord(sessionId);
  await journal.appendSettings(sessionId, Number(current.currentSettingsRevision), {
    providerId: patch.providerId ?? current.providerId,
    model: patch.model ?? current.model,
    reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort,
    authorizationMode: (patch.authorizationMode ?? current.authorizationMode) as AuthorizationMode,
  });
  return toSession(await getSessionRecord(sessionId));
}

export function updateSessionModel(
  sessionId: string,
  input: { providerId: string; model: string; reasoningEffort: ReasoningEffort },
): Promise<Session> {
  return updateSessionSettings(sessionId, input);
}

export function updateSessionAuthorizationMode(
  sessionId: string,
  authorizationMode: AuthorizationMode,
): Promise<Session> {
  return updateSessionSettings(sessionId, { authorizationMode });
}

export async function getSessionHistory(sessionId: string, _cursor: string): Promise<HistoryPage> {
  await getSessionRecord(sessionId);
  return { messages: await listMessages(sessionId), branches: [], history_cursor: null };
}

export async function selectSessionHistory(
  sessionId: string,
  input: { leaf_message_id: string; expected_revision: number },
): Promise<SessionDetail> {
  const session = runtimeSession(sessionId);
  const projection = await session.load();
  if (projection.position !== input.expected_revision) {
    throw new ConflictError("session history revision is stale", "history_revision_conflict", {
      expected_revision: input.expected_revision,
      current_revision: projection.position,
    });
  }
  const turnId =
    projection.view.turns[input.leaf_message_id] !== undefined
      ? input.leaf_message_id
      : Object.values(projection.view.deliveries).find((delivery) => delivery.deliveryId === input.leaf_message_id)
          ?.turnId;
  if (!turnId) throw new NotFoundError("history message not found");
  const changeId = `select:${randomBytes(8).toString("hex")}`;
  await session.transition({ commitId: changeId, at: new Date().toISOString() }, (view) =>
    SessionKernel.selectHistory(view, changeId, turnId),
  );
  return getSession(sessionId);
}

export async function deleteSession(sessionId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    const [row] = await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
    if (!row) throw new NotFoundError(`session ${sessionId} not found`);
    const [lease] = await tx.select().from(sessionTurnLeases).where(eq(sessionTurnLeases.sessionId, sessionId));
    if (lease && lease.expiresAt > new Date()) {
      throw new ConflictError("session has an active agent run; cancel it before deleting", "active_run_exists", {
        run_id: lease.turnId,
      });
    }
    await releaseSessionFileClaims(tx, { sessionId });
    await tx.delete(sessions).where(eq(sessions.id, sessionId));
  });
}

export async function getFeedbackTarget(sessionId: string, messageId: string) {
  const projection = await runtimeSession(sessionId).load();
  const turn = projection.view.turns[messageId];
  if (!turn) throw new NotFoundError("assistant reply not found");
  if (turn.status === "running") throw new ConflictError("reply is still in progress");
  const [modelRun] = await getDb()
    .select({ turnId: sessionModelRuns.ownerId, providerId: sessionSettings.providerId, model: sessionSettings.model })
    .from(sessionModelRuns)
    .innerJoin(
      sessionSettings,
      and(
        eq(sessionSettings.sessionId, sessionModelRuns.sessionId),
        eq(sessionSettings.revision, sessionModelRuns.settingsRevision),
      ),
    )
    .where(
      and(
        eq(sessionModelRuns.sessionId, sessionId),
        eq(sessionModelRuns.ownerType, "turn"),
        eq(sessionModelRuns.ownerId, messageId),
      ),
    )
    .orderBy(desc(sessionModelRuns.ordinal))
    .limit(1);
  return { turn_id: messageId, provider_id: modelRun?.providerId ?? null, model: modelRun?.model ?? null };
}

export async function updateSessionFileContent(
  sessionId: string,
  fileId: string,
  input: { content: string; expectedEtag: string; operationId: string; signal?: AbortSignal },
) {
  assertEditableFileSize(Buffer.byteLength(input.content, "utf8"));
  const bytes = new TextEncoder().encode(input.content);
  const contentSha256 = createHash("sha256").update(bytes).digest("hex");
  return coordinateCloudWorkspaceUserEdit(
    {
      sessionId,
      fileId,
      expectedEtag: input.expectedEtag,
      operationId: input.operationId,
      content: bytes,
      signal: input.signal,
    },
    (sandboxAttempt) =>
      saveSessionFile(
        {
          sessionId,
          fileId,
          expectedEtag: input.expectedEtag,
          sandboxAttempt,
          contentSha256,
          operationId: input.operationId,
          writerType: "user",
          writerId: input.operationId,
        },
        async (idempotencyKey, file, claim) => {
          const client = storageClient();
          await client.prepareClaim({ ...claim, assetId: file.asset_id, revisionId: file.revision_id, kind: "strong" });
          await client.activateClaim(claim);
          return client.appendRevision({
            ...claim,
            assetId: file.asset_id,
            baseRevisionId: file.revision_id,
            filename: file.filename,
            mediaType: file.mime_type,
            body: bytes,
            contentLength: bytes.byteLength,
            idempotencyKey,
            signal: input.signal,
          });
        },
      ),
  );
}

export async function authorizeFileDelivery(
  sessionId: string,
  fileId: string,
  expectedRevision?: string,
  maxDim?: number,
) {
  const file = await getSessionFile(sessionId, fileId);
  if (expectedRevision !== undefined && expectedRevision !== file.revision_id) {
    throw new ConflictError("session file changed while loading", "file_content_conflict");
  }
  return storageClient().mintDelivery({ assetId: file.asset_id, revisionId: file.revision_id, maxDim });
}

function isKnowledgeSourcePart(part: unknown, sourceId: string): boolean {
  if (!part || typeof part !== "object") return false;
  const value = part as Record<string, unknown>;
  if (value.type !== "source-document" || value.sourceId !== sourceId) return false;
  const providerMetadata = value.providerMetadata;
  if (!providerMetadata || typeof providerMetadata !== "object") return false;
  const chat = (providerMetadata as Record<string, unknown>).chat;
  return Boolean(
    chat && typeof chat === "object" && (chat as Record<string, unknown>).resolver === "knowledge-document",
  );
}

export function hasKnowledgeSourceReference(history: Message[], sourceId: string): boolean {
  return history.some((message) => message.content.parts.some((part) => isKnowledgeSourcePart(part, sourceId)));
}

export { getSessionFile };
