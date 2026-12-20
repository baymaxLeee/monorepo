import { createHash, randomBytes } from "node:crypto";

import type { ReasoningEffort } from "@repo/platform-client";
import {
  finalizeSessionTree,
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  RuntimeInteractionResponseStaleError,
  RuntimeTurnAttemptOwnershipConflictError,
  SessionCommands,
  type StoredRuntimeSession,
  type CreateRuntimeSessionInput,
  type RuntimeSessionSettings,
  type AuthorizationMode,
  type Principal,
  importedSessionHistory,
  type ResponseValue,
  type RuntimeInteractionPresentationBinding,
  type SessionView,
} from "@repo/runtime-core";
import type { UIMessage } from "ai";

import { sessionFileUrl } from "./agent/context/file-parts.js";
import { RequestError, ConflictError, NotFoundError } from "./errors.js";
import { assertEditableFileSize } from "./file-edit-limits.js";
import { isCanvasSession } from "./product.js";
import type { SessionFile } from "./session-file.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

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
  title?: string;
  attachments: SessionFile[];
  active_run_id: string | null;
  active_attempt_epoch: string | null;
  latest_run_id: string | null;
  interaction_bindings: InteractionPresentationBinding[];
}

export interface InteractionPresentationBinding {
  source_session_id: string;
  assistant_message_id: string;
  tool_call_id: string;
  interaction_id: string;
  subject_revision: number;
  idempotency_key: string;
  status: "open" | "settled";
  request: RuntimeInteractionPresentationBinding["request"];
  approval_options?: {
    accept_option_id: string;
    decline_option_id: string;
    session_option_id?: string;
  };
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function deterministicSessionId(requestId: string): string {
  return createHash("sha256").update(`runtime-session:${requestId}`).digest("hex").slice(0, 32);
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
    source_session_id: binding.sourceSessionId,
    assistant_message_id: binding.assistantMessageId,
    tool_call_id: binding.toolCallId,
    interaction_id: binding.interactionId,
    subject_revision: binding.subjectRevision,
    idempotency_key: binding.idempotencyKey,
    status: binding.status,
    request: binding.request,
    ...(binding.approvalOptions === undefined
      ? {}
      : {
          approval_options: {
            accept_option_id: binding.approvalOptions.acceptOptionId,
            decline_option_id: binding.approvalOptions.declineOptionId,
            ...(binding.approvalOptions.sessionOptionId === undefined
              ? {}
              : { session_option_id: binding.approvalOptions.sessionOptionId }),
          },
        }),
  }));
}

export interface ContentEdit {
  content: string;
  expectedEtag: string;
  operationId: string;
  signal?: AbortSignal;
}
export interface SessionStore {
  journal: {
    createSession(input: CreateRuntimeSessionInput, parent?: { sessionId: string; taskId: string }): Promise<void>;
    appendSettings(sessionId: string, patch: Partial<RuntimeSessionSettings>): Promise<{ wake: boolean } | null>;
    load(sessionId: string, beforePosition?: number): Promise<{ view: SessionView }>;
  };
  runtimeSession(sessionId: string): StoredRuntimeSession;
  getSessionRecord(sessionId: string): Promise<SessionRecord>;
  getSessionTitles(ids: string[]): Promise<Record<string, string | null>>;
  findStoredChild(id: string): Promise<StoredRuntimeSession | null>;
  listProviderSettings(sessionId: string): Promise<{ revision: number | bigint; providerId: string }[]>;
  latestAttempt(sessionId: string): Promise<{ turnId: string; attemptEpoch: bigint }[]>;
  listAttachments(sessionId: string): Promise<SessionFile[]>;
  liveAttempt(sessionId: string): Promise<{ turnId: string } | undefined>;
  deleteClosedTree(sessionId: string, closed: string[]): Promise<void>;
  feedbackModel(sessionId: string, messageId: string): Promise<{ providerId: string; model: string } | undefined>;
  forkSession(
    sourceId: string,
    messageId: string,
    requestId: string,
  ): Promise<{ id: string; source_session_id: string; source_message_id: string }>;
}
export interface SessionFiles {
  getSessionAttachment(sessionId: string, fileId: string): Promise<SessionFile>;
  getSessionFileForPreview(sessionId: string, fileId: string): Promise<SessionFile>;
  getReportImageForPreview(
    sessionId: string,
    reportId: string,
    revisionId: string,
    relative: string,
  ): Promise<SessionFile>;
  saveContent(
    sessionId: string,
    fileId: string,
    input: ContentEdit,
    bytes: Uint8Array,
    contentSha256: string,
  ): Promise<SessionFile>;
  mintDelivery(
    assetId: string,
    revisionId: string,
    maxDim?: number,
  ): Promise<{
    asset_id: string;
    revision_id: string;
    url: string;
    expires_at: string;
    filename: string;
    media_type: string;
    size_bytes: number;
  }>;
}

export type Sessions = ReturnType<typeof createSessions>;
export function createSessions(store: SessionStore, files: SessionFiles) {
  const { journal, runtimeSession, getSessionRecord, getSessionTitles, findStoredChild, forkSession } = store;
  const { getSessionFileForPreview, getSessionAttachment } = files;
  async function submitSessionInteractionResponse(
    sessionId: string,
    command: {
      interactionId: string;
      subjectRevision: number;
      idempotencyKey: string;
      value?: ResponseValue;
    },
    responder: { principal: Principal; channel: string },
  ) {
    await getSessionRecord(sessionId);
    try {
      const { response, projection, wake } = await runtimeSession(sessionId).respondToInteraction(command, {
        principal: responder.principal,
        source: { channel: responder.channel },
      });
      return {
        wake,
        outcome: response.outcome ?? response.status,
        response_id: response.responseId,
        revision: projection.position,
      };
    } catch (error) {
      if (error instanceof RuntimeTurnAttemptOwnershipConflictError) {
        throw new ConflictError("Turn still has an active execution owner", "active_run_exists");
      }
      if (error instanceof RuntimeInteractionResponseStaleError) {
        throw new ConflictError("Interaction response revision is stale", "interaction_response_stale", {
          interaction_id: command.interactionId,
          subject_revision: command.subjectRevision,
        });
      }
      throw error;
    }
  }

  async function listMessages(sessionId: string, snapshot?: SessionView): Promise<Message[]> {
    const view = snapshot ?? (await runtimeSession(sessionId).load()).view;
    const settings = await store.listProviderSettings(sessionId);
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

  async function getSession(sessionId: string): Promise<SessionDetail> {
    const [row, projection, attachments, latestAttempt] = await Promise.all([
      getSessionRecord(sessionId),
      runtimeSession(sessionId).load(),
      store.listAttachments(sessionId),
      store.latestAttempt(sessionId),
    ]);
    const messages = await listMessages(sessionId, projection.view);
    const activeTurn = projection.view.session.latestTurnId
      ? projection.view.turns[projection.view.session.latestTurnId]
      : undefined;
    const active = activeTurn?.status === "running" ? activeTurn.turnId : null;
    const attempt = latestAttempt[0]?.turnId === active ? latestAttempt[0] : null;
    return {
      ...toSession(row),
      title: projection.view.session.title?.text,
      revision: projection.position,
      messages,
      branches: [],
      history_cursor: null,
      attachments,
      active_run_id: active,
      active_attempt_epoch: attempt?.attemptEpoch.toString() ?? null,
      latest_run_id: projection.view.session.latestTurnId ?? null,
      interaction_bindings: projectInteractionBindings(sessionId, projection.view),
    };
  }

  async function createSession(
    input: {
      request_id: string;
      provider_id: string;
      model: string;
      reasoning_effort?: ReasoningEffort | null;
      authorization_mode?: AuthorizationMode | null;
    },
    product: "canvas" | "chat" = "chat",
  ): Promise<Session> {
    if (product === "canvas" && !isCanvasSession(input.request_id))
      throw new RequestError("invalid canvas session identity");
    const sessionId = product === "canvas" ? input.request_id : deterministicSessionId(input.request_id);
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

  async function readForkHistory(sessionId: string, beforePosition: number) {
    const { view } = await journal.load(sessionId, beforePosition);
    return importedSessionHistory(view, sessionId);
  }

  async function openDelegatedSession(work: { parentSessionId: string; childSessionId: string; taskId: string }) {
    const source = await getSessionRecord(work.parentSessionId);
    await journal.createSession(
      {
        sessionId: work.childSessionId,
        settings: {
          providerId: source.providerId,
          model: source.model,
          reasoningEffort: source.reasoningEffort,
          authorizationMode: source.authorizationMode as AuthorizationMode,
        },
      },
      { sessionId: source.id, taskId: work.taskId },
    );
    return runtimeSession(work.childSessionId);
  }

  async function updateSessionSettings(
    sessionId: string,
    patch: Partial<{
      providerId: string;
      model: string;
      reasoningEffort: ReasoningEffort;
      authorizationMode: AuthorizationMode;
    }>,
  ) {
    const result = await journal.appendSettings(sessionId, patch);
    if (!result) throw new NotFoundError("session not found");
    return { session: toSession(await getSessionRecord(sessionId)), wake: result.wake };
  }

  async function updateSessionModel(
    sessionId: string,
    input: { providerId: string; model: string; reasoningEffort: ReasoningEffort },
  ): Promise<Session> {
    return (await updateSessionSettings(sessionId, input)).session;
  }

  function updateSessionAuthorizationMode(sessionId: string, authorizationMode: AuthorizationMode) {
    return updateSessionSettings(sessionId, { authorizationMode });
  }

  async function getSessionHistory(sessionId: string, _cursor: string): Promise<HistoryPage> {
    await getSessionRecord(sessionId);
    return { messages: await listMessages(sessionId), branches: [], history_cursor: null };
  }

  async function selectSessionHistory(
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
      SessionCommands.selectHistory(view, changeId, turnId),
    );
    return getSession(sessionId);
  }

  async function deleteSession(
    sessionId: string,
    cancelTurn: (id: string, turnId: string) => Promise<void>,
  ): Promise<void> {
    const stored = await findStoredChild(sessionId);
    if (!stored) throw new NotFoundError(`session ${sessionId} not found`);
    const live = await store.liveAttempt(sessionId);
    if (live)
      throw new ConflictError("session has an active agent run; cancel it before deleting", "active_run_exists", {
        run_id: live.turnId,
      });
    const closed = await finalizeSessionTree(stored, { findChild: findStoredChild, cancelTurn }, "session-deleted");
    await store.deleteClosedTree(sessionId, closed);
  }

  async function getFeedbackTarget(sessionId: string, messageId: string) {
    const projection = await runtimeSession(sessionId).load();
    const turn = projection.view.turns[messageId];
    if (!turn) throw new NotFoundError("assistant reply not found");
    if (turn.status === "running") throw new ConflictError("reply is still in progress");
    const modelRun = await store.feedbackModel(sessionId, messageId);
    return { turn_id: messageId, provider_id: modelRun?.providerId ?? null, model: modelRun?.model ?? null };
  }

  async function updateSessionFileContent(sessionId: string, fileId: string, input: ContentEdit) {
    assertEditableFileSize(Buffer.byteLength(input.content, "utf8"));
    const bytes = new TextEncoder().encode(input.content);
    const contentSha256 = createHash("sha256").update(bytes).digest("hex");
    return files.saveContent(sessionId, fileId, input, bytes, contentSha256);
  }

  async function authorizeFileDelivery(
    sessionId: string,
    fileId: string,
    {
      revision_id: expectedRevision,
      max_dim: maxDim,
      relative_image: relativeImage,
    }: { revision_id?: string; max_dim?: number; relative_image?: string } = {},
  ) {
    if (relativeImage !== undefined) {
      if (!expectedRevision) throw new RequestError("report revision is required");
      const image = await files.getReportImageForPreview(sessionId, fileId, expectedRevision, relativeImage);
      return files.mintDelivery(image.asset_id, image.revision_id, maxDim);
    }
    const file = await getSessionFileForPreview(sessionId, fileId);
    if (expectedRevision !== undefined && expectedRevision !== file.revision_id) {
      throw new ConflictError("session file changed while loading", "file_content_conflict");
    }
    return files.mintDelivery(file.asset_id, file.revision_id, maxDim);
  }

  return {
    submitSessionInteractionResponse,
    listMessages,
    getSession,
    createSession,
    readForkHistory,
    openDelegatedSession,
    updateSessionModel,
    updateSessionAuthorizationMode,
    getSessionHistory,
    selectSessionHistory,
    deleteSession,
    getFeedbackTarget,
    updateSessionFileContent,
    authorizeFileDelivery,
    runtimeSession,
    getSessionRecord,
    getSessionTitles,
    findStoredChild,
    getSessionAttachment,
    getSessionFileForPreview,
    forkSession,
  };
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
