import { createHash, randomBytes } from "node:crypto";

import type { ApprovalPolicy, BuiltInPermissionProfileId } from "@repo/agent-runtime";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { storageClient } from "../infrastructure/clients/storage.js";
import { getDb } from "../infrastructure/persistence/index.js";
import {
  threadItems,
  threads,
  turnLeases,
  threadTurns,
  type PersistedThreadItemContent,
} from "../infrastructure/persistence/schema.js";
import { completedTurnTiming } from "../infrastructure/persistence/turn-timing.js";
import type { ReasoningEffort } from "../infrastructure/provider/provider-model.js";
import { coordinateCloudWorkspaceUserEdit } from "./cloud-workspace-edit.js";
import { ConflictError, NotFoundError } from "./errors.js";
import {
  getSessionFile,
  listSessionFiles,
  releaseSessionFileClaims,
  saveSessionFile,
  type SessionFile,
} from "./session-files.js";
import {
  publishSessionStepSettings,
  serializeSessionStepSettings,
  SESSION_STEP_SETTINGS_CHANNEL,
  type SessionStepSettings,
} from "./session-step-settings.js";
import { ATTACHMENT_ROOT } from "./workspace-paths.js";

export { getSessionFile } from "./session-files.js";
import { assertEditableFileSize } from "./file-edit-limits.js";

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
          const claimInput = claim;
          await client.prepareClaim({
            ...claimInput,
            assetId: file.asset_id,
            revisionId: file.revision_id,
            kind: "strong",
          });
          await client.activateClaim(claimInput);
          return client.appendRevision({
            ...claimInput,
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

export interface Session {
  id: string;
  model: string;
  provider_id: string;
  reasoning_effort: ReasoningEffort;
  approval_policy: ApprovalPolicy;
  permission_profile: BuiltInPermissionProfileId;
  created_at: string;
  updated_at: string;
  revision: number;
  selected_message_id: string | null;
}

export interface Message {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "system";
  content: PersistedThreadItemContent;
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

export interface SessionDetail extends Session {
  messages: Message[];
  branches: MessageBranchGroup[];
  attachments: SessionFile[];
  active_run_id: string | null;
  latest_run_id: string | null;
}

function iso(d: Date): string {
  return d.toISOString().replace("+00:00", "Z");
}

function toSession(row: typeof threads.$inferSelect): Session {
  return {
    id: row.id,
    model: row.model,
    provider_id: row.providerId,
    reasoning_effort: row.reasoningEffort as ReasoningEffort,
    approval_policy: row.approvalPolicy as ApprovalPolicy,
    permission_profile: row.permissionProfile as BuiltInPermissionProfileId,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    revision: Number(row.historyRevision),
    selected_message_id: row.selectedItemId,
  };
}

function toMessage(
  row: typeof threadItems.$inferSelect,
  timing?: { startedAt: Date | null; completedAt: Date | null; durationMs: number | null },
): Message {
  const metadata = row.content.metadata;
  const content =
    row.role === "assistant" && timing?.startedAt && timing.completedAt && metadata && typeof metadata === "object"
      ? {
          ...row.content,
          metadata: {
            ...metadata,
            startedAt: iso(timing.startedAt),
            completedAt: iso(timing.completedAt),
            ...(timing.durationMs !== null && { durationMs: timing.durationMs }),
          },
        }
      : row.content;
  return {
    id: row.id,
    session_id: row.threadId,
    role: row.role as Message["role"],
    content,
    status: row.status as Message["status"],
    parent_message_id: row.parentItemId,
    branch_index: row.branchIndex,
    created_at: iso(row.createdAt),
  };
}

export function selectMessagePath(allMessages: Message[], leafMessageId: string | null): Message[] {
  if (!leafMessageId) {
    return [];
  }
  const byId = new Map(allMessages.map((message) => [message.id, message] as const));
  const reversed: Message[] = [];
  const seen = new Set<string>();
  let current = byId.get(leafMessageId);
  if (!current) {
    throw new Error(`selected message ${leafMessageId} does not belong to the session`);
  }
  while (current) {
    if (seen.has(current.id)) {
      throw new Error(`message history contains a cycle at ${current.id}`);
    }
    seen.add(current.id);
    reversed.push(current);
    current = current.parent_message_id ? byId.get(current.parent_message_id) : undefined;
    if (reversed.at(-1)?.parent_message_id && !current) {
      throw new Error(`message history parent ${reversed.at(-1)!.parent_message_id} is missing`);
    }
  }
  return reversed.reverse();
}

export function buildMessageBranches(allMessages: Message[], selectedPath: Message[]): MessageBranchGroup[] {
  const children = new Map<string | null, Message[]>();
  for (const message of allMessages) {
    const siblings = children.get(message.parent_message_id) ?? [];
    siblings.push(message);
    children.set(message.parent_message_id, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort(
      (left, right) => left.branch_index - right.branch_index || left.created_at.localeCompare(right.created_at),
    );
  }

  const latestLeaf = (root: Message): Message => {
    let latest = root;
    const pending = [root];
    while (pending.length) {
      const current = pending.pop()!;
      const descendants = children.get(current.id) ?? [];
      if (descendants.length === 0 && (current.created_at > latest.created_at || latest === root)) {
        latest = current;
      }
      pending.push(...descendants);
    }
    return latest;
  };

  return selectedPath.flatMap((selected) => {
    const siblings = children.get(selected.parent_message_id) ?? [];
    if (siblings.length < 2) {
      return [];
    }
    return [
      {
        parent_message_id: selected.parent_message_id,
        selected_message_id: selected.id,
        candidates: siblings.map((candidate) => ({
          message_id: candidate.id,
          leaf_message_id: latestLeaf(candidate).id,
          role: candidate.role,
          created_at: candidate.created_at,
        })),
      },
    ];
  });
}

export async function getFeedbackTarget(sessionId: string, messageId: string) {
  const readTarget = async (threadId: string, itemId: string) => {
    const [item] = await getDb()
      .select({
        content: threadItems.content,
        status: threadItems.status,
        turn_id: threadItems.turnId,
        model: threadTurns.model,
        provider_id: threadTurns.providerId,
        turn_status: threadTurns.status,
      })
      .from(threadItems)
      .leftJoin(threadTurns, eq(threadTurns.id, threadItems.turnId))
      .where(and(eq(threadItems.threadId, threadId), eq(threadItems.id, itemId), eq(threadItems.role, "assistant")));
    return item;
  };
  const item = await readTarget(sessionId, messageId);
  if (!item) throw new NotFoundError("assistant reply not found");
  if (item.status === "streaming" || ["running", "cancel_requested", "waiting"].includes(item.turn_status ?? "")) {
    throw new ConflictError("reply is still in progress");
  }
  let target = item;
  const visited = new Set([`${sessionId}:${messageId}`]);
  while (!target.turn_id) {
    const fork = target.content.metadata?.fork;
    if (!fork || typeof fork !== "object" || Array.isArray(fork)) break;
    const sourceTurnId = "turnId" in fork && typeof fork.turnId === "string" ? fork.turnId : null;
    if (sourceTurnId) {
      return {
        turn_id: sourceTurnId,
        model: "model" in fork && typeof fork.model === "string" ? fork.model : null,
        provider_id: "providerId" in fork && typeof fork.providerId === "string" ? fork.providerId : null,
      };
    }
    const sourceSessionId =
      "conversationId" in fork && typeof fork.conversationId === "string"
        ? fork.conversationId
        : "sessionId" in fork && typeof fork.sessionId === "string"
          ? fork.sessionId
          : null;
    const sourceMessageId = "messageId" in fork && typeof fork.messageId === "string" ? fork.messageId : null;
    if (!sourceSessionId || !sourceMessageId) break;
    const key = `${sourceSessionId}:${sourceMessageId}`;
    if (visited.has(key) || visited.size >= 32) throw new ConflictError("fork feedback attribution is cyclic");
    visited.add(key);
    const source = await readTarget(sourceSessionId, sourceMessageId);
    if (!source) break;
    target = source;
  }
  return {
    turn_id: target.turn_id,
    model: target.content.metadata?.model ?? target.model,
    provider_id: target.content.metadata?.providerId ?? target.provider_id,
  };
}

async function readSessionMessages(db: ReturnType<typeof getDb> | SessionTransaction, sessionId: string) {
  const rows = await db
    .select({
      item: threadItems,
      turnStartedAt: threadTurns.startedAt,
      turnCompletedAt: threadTurns.completedAt,
      durationMs: threadTurns.durationMs,
    })
    .from(threadItems)
    .leftJoin(threadTurns, eq(threadTurns.id, threadItems.turnId))
    .where(eq(threadItems.threadId, sessionId))
    .orderBy(asc(threadItems.ordinal));
  return rows.map((message) =>
    toMessage(message.item, {
      startedAt: message.turnStartedAt,
      completedAt: message.turnCompletedAt,
      durationMs: message.durationMs,
    }),
  );
}

export async function getSession(sessionId: string): Promise<SessionDetail> {
  const row = await getSessionRow(sessionId);
  const db = getDb();
  const allMessages = await readSessionMessages(db, sessionId);
  const [latestRun] = await db
    .select({ id: threadTurns.id })
    .from(threadTurns)
    .where(eq(threadTurns.threadId, sessionId))
    .orderBy(desc(threadTurns.ordinal))
    .limit(1);
  const files = await listSessionFiles({ sessionId });
  const selectedMessages = selectMessagePath(allMessages, row.selectedItemId);
  return {
    ...toSession(row),
    messages: selectedMessages,
    branches: buildMessageBranches(allMessages, selectedMessages),
    attachments: files.filter((file) => file.workspace_path.startsWith(ATTACHMENT_ROOT)),
    active_run_id: null,
    latest_run_id: latestRun?.id ?? null,
  };
}

export async function createSession(input: {
  request_id: string;
  provider_id?: string | null;
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  approval_policy?: ApprovalPolicy | null;
  permission_profile?: BuiltInPermissionProfileId | null;
}): Promise<Session> {
  const db = getDb();
  const now = new Date();
  const id = randomBytes(6).toString("hex");
  const values = {
    id,
    model: input.model ?? "",
    providerId: input.provider_id ?? "",
    reasoningEffort: input.reasoning_effort ?? "medium",
    approvalPolicy: input.approval_policy ?? "on-request",
    permissionProfile: input.permission_profile ?? ":workspace",
    createRequestId: input.request_id,
    createdAt: now,
    updatedAt: now,
  };
  const [inserted] = await db.insert(threads).values(values).onConflictDoNothing().returning();
  if (inserted) return toSession(inserted);
  const [row] = await db.select().from(threads).where(eq(threads.createRequestId, input.request_id));
  if (!row) throw new ConflictError("session creation conflict");
  if (
    row.providerId !== (input.provider_id ?? "") ||
    row.model !== (input.model ?? "") ||
    row.reasoningEffort !== (input.reasoning_effort ?? "medium") ||
    row.approvalPolicy !== (input.approval_policy ?? "on-request") ||
    row.permissionProfile !== (input.permission_profile ?? ":workspace")
  ) {
    throw new ConflictError("request_id was already used with different session input");
  }
  return toSession(row);
}

export async function selectSessionHistory(
  sessionId: string,
  input: { leaf_message_id: string; expected_revision: number },
): Promise<SessionDetail> {
  const db = getDb();
  await db.transaction(async (tx) => {
    const [session] = await tx.select().from(threads).where(eq(threads.id, sessionId)).for("update");
    if (!session) throw new NotFoundError(`session ${sessionId} not found`);
    if (session.historyRevision !== BigInt(input.expected_revision)) {
      throw new ConflictError("session history revision is stale", "history_revision_conflict", {
        expected_revision: input.expected_revision,
        current_revision: Number(session.historyRevision),
      });
    }
    const now = new Date();
    const [lease] = await tx.select().from(turnLeases).where(eq(turnLeases.threadId, sessionId)).for("update");
    const [leasedRun] = lease
      ? await tx
          .select({ status: threadTurns.status })
          .from(threadTurns)
          .where(eq(threadTurns.id, lease.turnId))
          .for("update")
      : [];
    if (lease && leasedRun && ["running", "cancel_requested"].includes(leasedRun.status) && lease.expiresAt > now) {
      throw new ConflictError("cannot switch history while an agent run is active", "active_run_exists", {
        run_id: lease.turnId,
      });
    }
    if (lease) {
      await tx.delete(turnLeases).where(eq(turnLeases.turnId, lease.turnId));
      if (leasedRun && ["running", "cancel_requested"].includes(leasedRun.status)) {
        await tx
          .update(threadTurns)
          .set({ status: "interrupted", ...completedTurnTiming(now), error: "turn lease expired" })
          .where(eq(threadTurns.id, lease.turnId));
      }
    }
    const [leaf] = await tx
      .select({ id: threadItems.id })
      .from(threadItems)
      .where(and(eq(threadItems.id, input.leaf_message_id), eq(threadItems.threadId, sessionId)));
    if (!leaf) throw new NotFoundError(`message ${input.leaf_message_id} not found in session ${sessionId}`);
    await tx
      .update(threads)
      .set({
        selectedItemId: leaf.id,
        historyRevision: session.historyRevision + 1n,
        updatedAt: new Date(),
      })
      .where(eq(threads.id, sessionId));
  });
  return getSession(sessionId);
}

export async function deleteSession(sessionId: string): Promise<void> {
  const db = getDb();
  const now = new Date();
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(threads).where(eq(threads.id, sessionId)).for("update");
    if (!row) throw new NotFoundError(`session ${sessionId} not found`);
    const [lease] = await tx.select().from(turnLeases).where(eq(turnLeases.threadId, row.id)).for("update");
    const [leasedRun] = lease
      ? await tx
          .select({ status: threadTurns.status })
          .from(threadTurns)
          .where(eq(threadTurns.id, lease.turnId))
          .for("update")
      : [];
    if (lease && leasedRun && ["running", "cancel_requested"].includes(leasedRun.status) && lease.expiresAt > now) {
      throw new ConflictError("session has an active agent run; cancel it before deleting", "active_run_exists", {
        run_id: lease.turnId,
      });
    }
    if (lease && leasedRun && ["running", "cancel_requested"].includes(leasedRun.status)) {
      await tx
        .update(threadTurns)
        .set({ status: "interrupted", ...completedTurnTiming(now), error: "turn lease expired" })
        .where(eq(threadTurns.id, lease.turnId));
    }
    if (lease) await tx.delete(turnLeases).where(eq(turnLeases.turnId, lease.turnId));
    await releaseSessionFileClaims(tx, {
      sessionId: row.id,
    });
    await tx.delete(threads).where(eq(threads.id, row.id));
  });
}

export async function touchSession(sessionId: string): Promise<void> {
  const db = getDb();
  await db.update(threads).set({ updatedAt: new Date() }).where(eq(threads.id, sessionId));
}

export async function getSessionRow(sessionId: string): Promise<typeof threads.$inferSelect> {
  const db = getDb();
  const [row] = await db.select().from(threads).where(eq(threads.id, sessionId));
  if (!row) {
    throw new NotFoundError(`session ${sessionId} not found`);
  }
  return row;
}

export function sessionStepSettingsFromRow(
  row: Pick<
    typeof threads.$inferSelect,
    "id" | "settingsRevision" | "providerId" | "model" | "reasoningEffort" | "approvalPolicy" | "permissionProfile"
  >,
): SessionStepSettings {
  return {
    sessionId: row.id,
    revision: row.settingsRevision,
    providerId: row.providerId,
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    approvalPolicy: row.approvalPolicy as ApprovalPolicy,
    permissionProfile: row.permissionProfile as BuiltInPermissionProfileId,
  };
}

export async function getSessionStepSettings(sessionId: string): Promise<SessionStepSettings> {
  const [row] = await getDb()
    .select({
      id: threads.id,
      settingsRevision: threads.settingsRevision,
      providerId: threads.providerId,
      model: threads.model,
      reasoningEffort: threads.reasoningEffort,
      approvalPolicy: threads.approvalPolicy,
      permissionProfile: threads.permissionProfile,
    })
    .from(threads)
    .where(eq(threads.id, sessionId));
  if (!row) throw new NotFoundError(`session ${sessionId} not found`);
  return sessionStepSettingsFromRow(row);
}

export async function listMessages(sessionId: string, leafMessageId?: string | null): Promise<Message[]> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({ selectedItemId: threads.selectedItemId })
      .from(threads)
      .where(eq(threads.id, sessionId));
    const messages = await readSessionMessages(tx, sessionId);
    const selectedLeaf = leafMessageId === undefined ? (session?.selectedItemId ?? null) : leafMessageId;
    return selectMessagePath(messages, selectedLeaf);
  });
}

export async function createMessage(input: {
  id?: string;
  sessionId: string;
  role: string;
  content: PersistedThreadItemContent;
  status?: string;
  parentMessageId?: string | null;
  branchIndex?: number;
  select?: boolean;
}): Promise<Message> {
  const db = getDb();
  const id = input.id ?? randomBytes(8).toString("hex");
  const now = new Date();
  return db.transaction(async (tx) => {
    const [thread] = await tx.select().from(threads).where(eq(threads.id, input.sessionId)).for("update");
    if (!thread) throw new NotFoundError(`session ${input.sessionId} not found`);
    const ordinal = thread.itemSequence + 1n;
    await tx
      .insert(threadItems)
      .values({
        id,
        threadId: input.sessionId,
        ordinal,
        role: input.role,
        content: input.content,
        status: input.status ?? "ok",
        parentItemId: input.parentMessageId ?? null,
        branchIndex: input.branchIndex ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    const [row] = await tx.select().from(threadItems).where(eq(threadItems.id, id));
    if (!row || row.threadId !== input.sessionId || row.role !== input.role) {
      throw new Error(`message id ${id} already belongs to a different message`);
    }
    if (row.ordinal === ordinal) {
      await tx
        .update(threads)
        .set({
          itemSequence: ordinal,
          ...(input.select ? { selectedItemId: row.id } : {}),
          updatedAt: now,
        })
        .where(eq(threads.id, input.sessionId));
    }
    return toMessage(row);
  });
}

export async function updateMessageContent(input: {
  id: string;
  sessionId: string;
  content: PersistedThreadItemContent;
  status?: string;
}): Promise<void> {
  await getDb()
    .update(threadItems)
    .set({
      content: input.content,
      status: input.status ?? "ok",
      revision: sql`${threadItems.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(and(eq(threadItems.id, input.id), eq(threadItems.threadId, input.sessionId)));
}

type SessionTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
const UNFINISHED_TURN_STATUSES = ["running", "cancel_requested", "waiting"] as const;

export async function unfinishedSessionTurnId(
  sessionId: string,
  { includeWaiting = true } = {},
): Promise<string | null> {
  const [run] = await getDb()
    .select({ id: threadTurns.id })
    .from(threadTurns)
    .where(
      and(
        eq(threadTurns.threadId, sessionId),
        inArray(threadTurns.status, includeWaiting ? [...UNFINISHED_TURN_STATUSES] : ["running", "cancel_requested"]),
      ),
    )
    .orderBy(desc(threadTurns.ordinal))
    .limit(1);
  return run?.id ?? null;
}

export async function updateSessionModel(
  sessionId: string,
  input: { providerId: string; model: string; reasoningEffort: ReasoningEffort },
): Promise<Session> {
  const row = await getDb().transaction(async (tx) => {
    const [updated] = await tx
      .update(threads)
      .set({ ...input, settingsRevision: sql`${threads.settingsRevision} + 1`, updatedAt: new Date() })
      .where(eq(threads.id, sessionId))
      .returning();
    if (!updated) throw new NotFoundError("session not found");
    await tx.execute(
      sql`SELECT pg_notify(${SESSION_STEP_SETTINGS_CHANNEL}, ${serializeSessionStepSettings(sessionStepSettingsFromRow(updated))})`,
    );
    return updated;
  });
  publishSessionStepSettings(sessionStepSettingsFromRow(row));
  return toSession(row);
}

export async function updateSessionExecutionPolicy(
  sessionId: string,
  input: { approvalPolicy: ApprovalPolicy; permissionProfile: BuiltInPermissionProfileId },
): Promise<Session> {
  const row = await getDb().transaction(async (tx) => {
    const [updated] = await tx
      .update(threads)
      .set({ ...input, settingsRevision: sql`${threads.settingsRevision} + 1`, updatedAt: new Date() })
      .where(eq(threads.id, sessionId))
      .returning();
    if (!updated) throw new NotFoundError("session not found");
    await tx.execute(
      sql`SELECT pg_notify(${SESSION_STEP_SETTINGS_CHANNEL}, ${serializeSessionStepSettings(sessionStepSettingsFromRow(updated))})`,
    );
    return updated;
  });
  publishSessionStepSettings(sessionStepSettingsFromRow(row));
  return toSession(row);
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
  return storageClient().mintDelivery({
    assetId: file.asset_id,
    revisionId: file.revision_id,
    maxDim,
  });
}
