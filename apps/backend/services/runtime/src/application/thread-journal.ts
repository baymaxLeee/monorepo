import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { AuthorizationMode } from "@repo/agent-runtime";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { storageClient } from "../infrastructure/clients/storage.js";
import { getDb } from "../infrastructure/persistence/index.js";
import {
  threadArtifactCleanupOutbox,
  threadItemVersions,
  threadItems,
  threadSettings,
  threads,
  turnAttempts,
  turnLeases,
  threadTurns,
  turnSteps,
  type PersistedThreadItemContent,
} from "../infrastructure/persistence/schema.js";
import {
  updateCurrentThreadSettings,
  type ThreadSettingsPatch,
} from "../infrastructure/persistence/thread-settings.js";
import { completedTurnTiming } from "../infrastructure/persistence/turn-timing.js";
import type { ReasoningEffort } from "../infrastructure/provider/provider-model.js";
import { coordinateCloudWorkspaceUserEdit } from "./cloud-workspace-edit.js";
import { ConflictError, NotFoundError } from "./errors.js";
import {
  forkSessionFileRows,
  getSessionFile,
  listSessionFiles,
  releaseSessionFileClaims,
  saveSessionFile,
  type SessionFile,
} from "./session-files.js";
import { forkMessageContent } from "./thread-fork-content.js";
import type { TurnStepSettings } from "./turn-step-settings.js";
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
}

function iso(d: Date): string {
  return d.toISOString().replace("+00:00", "Z");
}

export type SessionRow = typeof threads.$inferSelect & {
  settingsRevision: bigint;
  providerId: string;
  model: string;
  reasoningEffort: string;
  authorizationMode: string;
};

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    model: row.model,
    provider_id: row.providerId,
    reasoning_effort: row.reasoningEffort as ReasoningEffort,
    authorization_mode: row.authorizationMode as AuthorizationMode,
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

export async function getFeedbackTarget(sessionId: string, messageId: string) {
  const readTurnModel = async (turnId: string) => {
    const [settings] = await getDb()
      .select({ model: threadSettings.model, provider_id: threadSettings.providerId })
      .from(turnSteps)
      .innerJoin(
        threadSettings,
        and(eq(threadSettings.threadId, turnSteps.threadId), eq(threadSettings.revision, turnSteps.settingsRevision)),
      )
      .where(and(eq(turnSteps.turnId, turnId), eq(turnSteps.kind, "model")))
      .orderBy(desc(turnSteps.attemptEpoch), desc(turnSteps.stepIndex))
      .limit(1);
    return settings ?? { model: null, provider_id: null };
  };
  const readTarget = async (threadId: string, itemId: string) => {
    const [item] = await getDb()
      .select({
        content: threadItems.content,
        status: threadItems.status,
        turn_id: threadItems.turnId,
        feedback_turn_id: threadItems.feedbackTurnId,
        feedback_provider_id: threadItems.feedbackProviderId,
        feedback_model: threadItems.feedbackModel,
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
  if (item.feedback_turn_id)
    return {
      turn_id: item.feedback_turn_id,
      provider_id: item.feedback_provider_id,
      model: item.feedback_model,
    };
  return {
    turn_id: item.turn_id,
    ...(item.turn_id ? await readTurnModel(item.turn_id) : { model: null, provider_id: null }),
  };
}

async function readPath(db: SessionTransaction, sessionId: string, leaf: string | null, paged: boolean) {
  if (!leaf) return [];
  const weight = paged ? sql`octet_length(i.content::text)::bigint` : sql`0::bigint`;
  const ancestors = sql`(WITH RECURSIVE path(id,parent,ordinal,depth,bytes) AS (
    SELECT i.id,i.parent_item_id,i.ordinal,1,${weight} FROM thread_items i WHERE i.thread_id=${sessionId} AND i.id=${leaf}
    UNION ALL
    SELECT i.id,i.parent_item_id,i.ordinal,p.depth+1,p.bytes+${weight}
    FROM path p JOIN thread_items i ON i.thread_id=${sessionId} AND i.id=p.parent AND i.ordinal<p.ordinal
    ${paged ? sql`WHERE p.depth<40 AND p.bytes+${weight}<=1048576` : sql``}
  ) SELECT id FROM path)`;
  const rows = await db
    .select({
      item: threadItems,
      turnStartedAt: threadTurns.startedAt,
      turnCompletedAt: threadTurns.completedAt,
      durationMs: threadTurns.durationMs,
    })
    .from(threadItems)
    .leftJoin(threadTurns, eq(threadTurns.id, threadItems.turnId))
    .where(and(eq(threadItems.threadId, sessionId), inArray(threadItems.id, ancestors)))
    .orderBy(asc(threadItems.ordinal));
  if (!rows.length) throw new NotFoundError("history message not found");
  if (!paged && rows[0]!.item.parentItemId !== null)
    throw new Error("message history has a missing or unordered parent");
  return rows.map((message) =>
    toMessage(message.item, {
      startedAt: message.turnStartedAt,
      completedAt: message.turnCompletedAt,
      durationMs: message.durationMs,
    }),
  );
}

async function readHistoryPage(tx: SessionTransaction, sessionId: string, leaf: string | null): Promise<HistoryPage> {
  const messages = await readPath(tx, sessionId, leaf, true);
  if (!messages.length) return { messages, branches: [], history_cursor: null };
  // Sibling probes use ux_thread_items_sibling_branch. Linear pages never expand a subtree.
  const rows = await tx.execute<{
    selected: string;
    parent: string | null;
    id: string;
    role: Message["role"];
    leaf: string;
    created_at: string;
  }>(sql`
    WITH RECURSIVE siblings AS (
      SELECT s.id AS selected,c.id,c.parent_item_id AS parent,c.role,c.ordinal,c.branch_index,c.created_at
      FROM thread_items s JOIN thread_items c ON c.thread_id=s.thread_id AND coalesce(c.parent_item_id,'')=coalesce(s.parent_item_id,'')
      WHERE s.thread_id=${sessionId} AND ${inArray(
        sql`s.id`,
        messages.map((m) => m.id),
      )}
        AND EXISTS(SELECT 1 FROM thread_items x WHERE x.thread_id=s.thread_id
          AND coalesce(x.parent_item_id,'')=coalesce(s.parent_item_id,'') AND x.id<>s.id)
    ), tree(root,id,ordinal) AS (
      SELECT id,id,ordinal FROM siblings UNION ALL
      SELECT t.root,i.id,i.ordinal FROM tree t JOIN thread_items i ON i.thread_id=${sessionId} AND i.parent_item_id=t.id AND i.ordinal>t.ordinal
    ), latest AS (SELECT DISTINCT ON(root) root,id FROM tree ORDER BY root,ordinal DESC)
    SELECT s.selected,s.parent,s.id,s.role,s.created_at,l.id AS leaf
    FROM siblings s JOIN latest l ON l.root=s.id ORDER BY s.selected,s.branch_index`);
  const groups = new Map<string, MessageBranchGroup>();
  for (const row of rows) {
    const group = groups.get(row.selected) ?? {
      selected_message_id: row.selected,
      parent_message_id: row.parent,
      candidates: [],
    };
    group.candidates.push({
      message_id: row.id,
      leaf_message_id: row.leaf,
      role: row.role,
      created_at: new Date(row.created_at).toISOString(),
    });
    groups.set(row.selected, group);
  }
  return {
    messages,
    history_cursor: messages[0]!.parent_message_id,
    branches: messages.flatMap((m) => groups.get(m.id) ?? []),
  };
}

const historyRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function getSessionHistory(sessionId: string, cursor: string) {
  return getDb().transaction((tx) => readHistoryPage(tx, sessionId, cursor), historyRead);
}

export async function getSession(sessionId: string): Promise<SessionDetail> {
  return getDb().transaction(async (tx) => {
    const row = await getSessionRow(sessionId, tx);
    const page = await readHistoryPage(tx, sessionId, row.selectedItemId);
    const [latestRun] = await tx
      .select({ id: threadTurns.id })
      .from(threadTurns)
      .where(eq(threadTurns.threadId, sessionId))
      .orderBy(desc(threadTurns.ordinal))
      .limit(1);
    const files = await listSessionFiles({ sessionId }, tx, ATTACHMENT_ROOT);
    const active = await unfinishedSessionTurnBinding(sessionId, {}, tx);
    return {
      ...toSession(row),
      ...page,
      attachments: files,
      active_run_id: active?.id ?? null,
      active_attempt_epoch: active?.attemptEpoch.toString() ?? null,
      latest_run_id: latestRun?.id ?? null,
    };
  }, historyRead);
}

export async function createSession(input: {
  request_id: string;
  provider_id?: string | null;
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  authorization_mode?: AuthorizationMode | null;
}): Promise<Session> {
  const db = getDb();
  const now = new Date();
  const id = randomBytes(6).toString("hex");
  const values = {
    id,
    createRequestId: input.request_id,
    createdAt: now,
    updatedAt: now,
  };
  const requested = {
    providerId: input.provider_id ?? "",
    model: input.model ?? "",
    reasoningEffort: input.reasoning_effort ?? "medium",
    authorizationMode: input.authorization_mode ?? "ask-for-approval",
  };
  const inserted = await db.transaction(async (tx) => {
    const [thread] = await tx.insert(threads).values(values).onConflictDoNothing().returning();
    if (!thread) return null;
    await tx.insert(threadSettings).values({
      threadId: thread.id,
      revision: 1n,
      ...requested,
      createdAt: now,
    });
    return { ...thread, settingsRevision: 1n, ...requested } satisfies SessionRow;
  });
  if (inserted) return toSession(inserted);
  const [existing] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(eq(threads.createRequestId, input.request_id));
  if (!existing) throw new ConflictError("session creation conflict");
  const row = await getSessionRow(existing.id);
  if (
    row.providerId !== requested.providerId ||
    row.model !== requested.model ||
    row.reasoningEffort !== requested.reasoningEffort ||
    row.authorizationMode !== requested.authorizationMode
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

type SessionTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type SessionDatabase = SessionTransaction | ReturnType<typeof getDb>;

export async function getSessionRow(sessionId: string, db: SessionDatabase = getDb()): Promise<SessionRow> {
  const [row] = await db
    .select({ thread: threads, settings: threadSettings })
    .from(threads)
    .innerJoin(
      threadSettings,
      and(eq(threadSettings.threadId, threads.id), eq(threadSettings.revision, threads.currentSettingsRevision)),
    )
    .where(eq(threads.id, sessionId))
    .limit(1);
  if (!row) {
    throw new NotFoundError(`session ${sessionId} not found`);
  }
  return {
    ...row.thread,
    settingsRevision: row.settings.revision,
    providerId: row.settings.providerId,
    model: row.settings.model,
    reasoningEffort: row.settings.reasoningEffort,
    authorizationMode: row.settings.authorizationMode,
  };
}

export function turnStepSettingsFromRow(
  row: Pick<SessionRow, "id" | "settingsRevision" | "providerId" | "model" | "reasoningEffort" | "authorizationMode">,
  turnId: string,
  attemptEpoch: bigint,
): TurnStepSettings {
  return {
    threadId: row.id,
    turnId,
    attemptEpoch,
    revision: row.settingsRevision,
    providerId: row.providerId,
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    authorizationMode: row.authorizationMode as AuthorizationMode,
  };
}

export async function listMessages(sessionId: string, leafMessageId?: string | null): Promise<Message[]> {
  const db = getDb();
  return db.transaction(async (tx) => {
    if (leafMessageId !== undefined) return readPath(tx, sessionId, leafMessageId, false);
    const [session] = await tx
      .select({ selectedItemId: threads.selectedItemId })
      .from(threads)
      .where(eq(threads.id, sessionId))
      .for("share");
    return readPath(tx, sessionId, session?.selectedItemId ?? null, false);
  });
}

/** Repairs only the current content/status projection from its immutable version.
 * Stable item identity and tree coordinates remain owned by thread_items. */
export async function rebuildThreadItemProjection(sessionId: string, messageId: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(threadItems)
      .where(and(eq(threadItems.threadId, sessionId), eq(threadItems.id, messageId)))
      .for("update");
    if (!item) throw new NotFoundError("message not found");
    const [version] = await tx
      .select()
      .from(threadItemVersions)
      .where(and(eq(threadItemVersions.threadId, sessionId), eq(threadItemVersions.itemId, messageId)))
      .orderBy(desc(threadItemVersions.revision))
      .limit(1);
    if (!version) throw new Error(`message ${messageId} has no durable version`);
    if (version.revision !== item.revision) {
      throw new ConflictError("message projection revision drifted from its durable version");
    }
    if (version.status === item.status && isDeepStrictEqual(version.content, item.content)) return false;
    const repaired = await tx
      .update(threadItems)
      .set({ content: version.content, status: version.status, updatedAt: version.createdAt })
      .where(
        and(
          eq(threadItems.threadId, sessionId),
          eq(threadItems.id, messageId),
          eq(threadItems.revision, version.revision),
        ),
      )
      .returning({ id: threadItems.id });
    if (repaired.length !== 1) throw new ConflictError("message projection changed during repair");
    return true;
  });
}

export async function hasUnfinishedThreadTurn(threadId: string): Promise<boolean> {
  const rows = await getDb()
    .select({ id: threadTurns.id })
    .from(threadTurns)
    .where(
      and(eq(threadTurns.threadId, threadId), inArray(threadTurns.status, ["running", "cancel_requested", "waiting"])),
    )
    .limit(1);
  return rows.length > 0;
}

export async function reserveThreadFork(threadId: string, now: Date): Promise<void> {
  // The cleanup relay leases this compensation intent. If publication fails
  // after copying external files, it releases the orphaned claims.
  await getDb().insert(threadArtifactCleanupOutbox).values({
    threadId,
    createdAt: now,
    availableAt: now,
    claimedAt: now,
  });
}

export async function publishThreadFork(
  source: SessionRow,
  threadId: string,
  now: Date,
  history: Message[],
): Promise<void> {
  await getDb().transaction(async (tx) => {
    // Turn admission advances turnSequence under the same Thread row lock. A
    // Turn that starts and finishes during file copying still invalidates the
    // snapshot before any child journal rows become visible.
    const [current] = await tx
      .select({ turnSequence: threads.turnSequence, historyRevision: threads.historyRevision })
      .from(threads)
      .where(eq(threads.id, source.id))
      .for("no key update");
    if (
      !current ||
      current.turnSequence !== source.turnSequence ||
      current.historyRevision !== source.historyRevision
    ) {
      throw new ConflictError("原会话已开始新的生成，请重试创建分支");
    }
    const reserved = await tx
      .delete(threadArtifactCleanupOutbox)
      .where(
        and(
          eq(threadArtifactCleanupOutbox.threadId, threadId),
          eq(threadArtifactCleanupOutbox.claimedAt, now),
          eq(threadArtifactCleanupOutbox.attempts, 0),
        ),
      )
      .returning();
    if (!reserved.length) throw new ConflictError("分支文件准备超时，请重试");
    const copiedIds = history.map(() => randomBytes(16).toString("hex"));
    await tx.insert(threads).values({
      id: threadId,
      createRequestId: `fork:${threadId}`,
      itemSequence: BigInt(history.length),
      selectedItemId: copiedIds.at(-1) ?? null,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(threadSettings).values({
      threadId,
      revision: 1n,
      providerId: source.providerId,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      authorizationMode: source.authorizationMode,
      createdAt: now,
    });
    const fileIds = await forkSessionFileRows(tx, {
      sourceSessionId: source.id,
      sessionId: threadId,
      now,
    });
    const sourceItems = await tx
      .select({
        id: threadItems.id,
        turnId: threadItems.turnId,
        feedbackTurnId: threadItems.feedbackTurnId,
        feedbackProviderId: threadItems.feedbackProviderId,
        feedbackModel: threadItems.feedbackModel,
      })
      .from(threadItems)
      .where(
        and(
          eq(threadItems.threadId, source.id),
          inArray(
            threadItems.id,
            history.map((message) => message.id),
          ),
        ),
      );
    const sourceItemById = new Map(sourceItems.map((item) => [item.id, item]));
    const sourceTurnIds = sourceItems.flatMap((item) => (item.turnId ? [item.turnId] : []));
    const sourceSteps = sourceTurnIds.length
      ? await tx
          .select({
            turnId: turnSteps.turnId,
            attemptEpoch: turnSteps.attemptEpoch,
            stepIndex: turnSteps.stepIndex,
            providerId: threadSettings.providerId,
            model: threadSettings.model,
          })
          .from(turnSteps)
          .innerJoin(
            threadSettings,
            and(
              eq(threadSettings.threadId, turnSteps.threadId),
              eq(threadSettings.revision, turnSteps.settingsRevision),
            ),
          )
          .where(and(inArray(turnSteps.turnId, sourceTurnIds), eq(turnSteps.kind, "model")))
          .orderBy(desc(turnSteps.attemptEpoch), desc(turnSteps.stepIndex))
      : [];
    const sourceSettingsByTurn = new Map<string, { providerId: string; model: string }>();
    for (const step of sourceSteps)
      if (!sourceSettingsByTurn.has(step.turnId))
        sourceSettingsByTurn.set(step.turnId, { providerId: step.providerId, model: step.model });
    await tx.insert(threadItems).values(
      history.map((message, index) => {
        const sourceItem = sourceItemById.get(message.id);
        const sourceSettings = sourceItem?.turnId ? sourceSettingsByTurn.get(sourceItem.turnId) : null;
        const attribution =
          sourceItem?.turnId && sourceSettings
            ? { turnId: sourceItem.turnId, ...sourceSettings }
            : sourceItem?.feedbackTurnId && sourceItem.feedbackProviderId && sourceItem.feedbackModel
              ? {
                  turnId: sourceItem.feedbackTurnId,
                  providerId: sourceItem.feedbackProviderId,
                  model: sourceItem.feedbackModel,
                }
              : null;
        return {
          id: copiedIds[index],
          parentItemId: copiedIds[index - 1] ?? null,
          branchIndex: 0,
          threadId,
          ordinal: BigInt(index + 1),
          role: message.role,
          content: forkMessageContent(message.content, {
            sourceId: source.id,
            sessionId: threadId,
            messageId: message.id,
            fileIds,
          }),
          feedbackTurnId: attribution?.turnId ?? null,
          feedbackProviderId: attribution?.providerId ?? null,
          feedbackModel: attribution?.model ?? null,
          status: message.status === "streaming" ? "failed" : message.status,
          // Preserve exact transcript order even when original timestamps tie.
          createdAt: new Date(now.getTime() - history.length + index),
          updatedAt: new Date(now.getTime() - history.length + index),
        };
      }),
    );
  });
}

export async function releaseThreadForkReservation(threadId: string, now: Date): Promise<void> {
  await getDb()
    .delete(threadArtifactCleanupOutbox)
    .where(and(eq(threadArtifactCleanupOutbox.threadId, threadId), eq(threadArtifactCleanupOutbox.claimedAt, now)));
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

const UNFINISHED_TURN_STATUSES = ["running", "cancel_requested", "waiting"] as const;

export async function unfinishedSessionTurnBinding(
  sessionId: string,
  { includeWaiting = true } = {},
  db: SessionTransaction | ReturnType<typeof getDb> = getDb(),
): Promise<{ id: string; attemptEpoch: bigint } | null> {
  const [run] = await db
    .select({ id: threadTurns.id, attemptEpoch: turnAttempts.attemptEpoch })
    .from(threadTurns)
    .innerJoin(turnAttempts, eq(turnAttempts.turnId, threadTurns.id))
    .where(
      and(
        eq(threadTurns.threadId, sessionId),
        inArray(threadTurns.status, includeWaiting ? [...UNFINISHED_TURN_STATUSES] : ["running", "cancel_requested"]),
      ),
    )
    .orderBy(desc(threadTurns.ordinal), desc(turnAttempts.attemptEpoch))
    .limit(1);
  return run ?? null;
}

export async function unfinishedSessionTurnId(
  sessionId: string,
  options: { includeWaiting?: boolean } = {},
  db: SessionTransaction | ReturnType<typeof getDb> = getDb(),
): Promise<string | null> {
  return (await unfinishedSessionTurnBinding(sessionId, options, db))?.id ?? null;
}

async function updateSessionSettings(sessionId: string, patch: ThreadSettingsPatch): Promise<Session> {
  const result = await getDb().transaction(async (tx) => {
    const [thread] = await tx.select().from(threads).where(eq(threads.id, sessionId)).for("update");
    if (!thread) throw new NotFoundError("session not found");
    const now = new Date();
    const current = await updateCurrentThreadSettings(tx, thread, patch, now);
    const updated = {
      ...thread,
      currentSettingsRevision: current.settings.revision,
      ...current.settings,
      settingsRevision: current.settings.revision,
    };
    return { row: updated, changed: current.changed };
  });
  return toSession(result.row);
}

export async function updateSessionModel(
  sessionId: string,
  input: { providerId: string; model: string; reasoningEffort: ReasoningEffort },
): Promise<Session> {
  return updateSessionSettings(sessionId, input);
}

export async function updateSessionAuthorizationMode(
  sessionId: string,
  authorizationMode: AuthorizationMode,
): Promise<Session> {
  return updateSessionSettings(sessionId, { authorizationMode });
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
