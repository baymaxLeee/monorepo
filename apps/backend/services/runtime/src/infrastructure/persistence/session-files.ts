import { randomBytes } from "node:crypto";

import { TurnAbortError } from "@repo/runtime-core";
import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type postgres from "postgres";

import { ConflictError, NotFoundError, RequestError } from "../../application/errors.js";
import { assertEditableFileSize, editableFileByteLimit } from "../../application/file-edit-limits.js";
import type { SessionFile } from "../../application/session-file.js";
import { ATTACHMENT_ROOT, isValidWorkspacePath } from "../../application/workspace-paths.js";
import { getDb } from "./index.js";
import { requireOwnedAttempt } from "./ownership.js";
import {
  assetClaimIntents,
  sessionArtifactOccurrences,
  sessionFiles,
  sessionFileSaveOperations,
  sessions,
  sessionTurnSandboxExecutions,
  sessionWorkspaceEffects,
} from "./schema.js";
import { recordWorkspaceCheckout, type WorkspaceAttempt } from "./workspace-checkout.js";

type FileScope = {
  sessionId: string;
  sandboxAttempt?: WorkspaceAttempt;
  workspaceEffect?: WorkspaceEffectContext;
  publication?: ArtifactOccurrenceContext;
};

export interface WorkspaceEffectContext {
  id: string;
  producer: "artifact-tool" | "workspace-finalizer";
  callId?: string;
}

export interface ArtifactOccurrenceContext {
  occurrenceId: string;
  callId: string;
  artifactIndex: number;
}

type ChatTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

function toSessionFile(row: typeof sessionFiles.$inferSelect): SessionFile {
  return {
    id: row.id,
    session_id: row.sessionId,
    title: row.title,
    filename: row.filename,
    workspace_path: row.workspacePath,
    workspace_state: row.workspaceState as SessionFile["workspace_state"],
    path_generation: Number(row.pathGeneration),
    mime_type: row.mediaType,
    size: row.sizeBytes,
    asset_id: row.assetId,
    revision_id: row.revisionId,
    sha256: row.sha256,
    editable:
      !row.workspacePath.startsWith(ATTACHMENT_ROOT) &&
      isEditableSessionFile(row.filename, row.mediaType) &&
      row.sizeBytes <= editableFileByteLimit(),
    edit_max_bytes: editableFileByteLimit(),
    etag: formatContentEtag(row.contentEtag),
    last_writer: {
      type: row.lastWriterType as SessionFile["last_writer"]["type"],
      id: row.lastWriterId,
    },
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

const EDITABLE_EXTENSIONS = new Set([
  "css",
  "go",
  "htm",
  "html",
  "js",
  "json",
  "jsx",
  "md",
  "markdown",
  "mjs",
  "cjs",
  "py",
  "rs",
  "ts",
  "tsx",
  "txt",
  "yaml",
  "yml",
]);

function normalizedMediaType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

export function isEditableSessionFile(filename: string, mediaType: string): boolean {
  const extension = filename.toLowerCase().split(".").at(-1) ?? "";
  const mime = normalizedMediaType(mediaType);
  const textLikeMime = mime.startsWith("text/") || mime === "application/json" || mime === "application/yaml";
  return EDITABLE_EXTENSIONS.has(extension) && textLikeMime;
}

function formatContentEtag(token: string): string {
  return `"${token}"`;
}

function newContentEtag(): string {
  return randomBytes(16).toString("hex");
}

function scopeCondition(scope: FileScope) {
  return eq(sessions.id, scope.sessionId);
}

async function lockFileSession(tx: ChatTransaction, scope: FileScope) {
  const [session] = await tx.select({ id: sessions.id }).from(sessions).where(scopeCondition(scope)).for("update");
  if (!session) throw new NotFoundError(`session ${scope.sessionId} not found`);
}

async function requireWorkspaceWriter(
  tx: ChatTransaction,
  sessionId: string,
  attempt: WorkspaceAttempt,
  conflict: () => ConflictError,
) {
  try {
    await requireOwnedAttempt(tx, { sessionId, runId: attempt.runId, attemptEpoch: BigInt(attempt.attemptEpoch) });
  } catch (error) {
    if (error instanceof TurnAbortError || (error instanceof ConflictError && error.code === "run_lease_lost"))
      throw conflict();
    throw error;
  }
}

// A missing lease is not evidence of an empty workspace. The execution
// remains authoritative until its finalizer releases the guest.
export async function lockWorkspaceForEdit(tx: ChatTransaction, sessionId: string) {
  await lockFileSession(tx, { sessionId });
  const [execution] = await tx
    .select()
    .from(sessionTurnSandboxExecutions)
    .where(
      and(eq(sessionTurnSandboxExecutions.sessionId, sessionId), ne(sessionTurnSandboxExecutions.state, "released")),
    )
    .limit(1);
  if (!execution) return null;
  if (execution.state !== "active" || !execution.sandboxId) throw workspaceBusy();
  await requireWorkspaceWriter(
    tx,
    sessionId,
    {
      runId: execution.turnId,
      attemptEpoch: execution.attemptEpoch.toString(),
    },
    workspaceBusy,
  );
  return execution;
}

function workspaceBusy() {
  return new ConflictError("workspace guest is changing or has lost ownership", "workspace_busy");
}

async function lockFileSave(tx: ChatTransaction, input: SessionFileSaveInput) {
  if (input.writerType !== "user") return lockFileWriter(tx, input);
  const execution = await lockWorkspaceForEdit(tx, input.sessionId);
  if (
    execution?.turnId !== input.sandboxAttempt?.runId ||
    execution?.attemptEpoch.toString() !== input.sandboxAttempt?.attemptEpoch
  )
    throw workspaceBusy();
}

async function lockFileWriter(tx: ChatTransaction, scope: FileScope) {
  await lockFileSession(tx, scope);
  if (!scope.sandboxAttempt) return;
  if (scope.workspaceEffect?.producer === "workspace-finalizer") {
    // The Turn may have already parked or settled. The finalizer owns its frozen
    // guest until the sandbox execution is released, including crash recovery.
    const [execution] = await tx
      .select({ state: sessionTurnSandboxExecutions.state })
      .from(sessionTurnSandboxExecutions)
      .where(
        and(
          eq(sessionTurnSandboxExecutions.sessionId, scope.sessionId),
          eq(sessionTurnSandboxExecutions.turnId, scope.sandboxAttempt.runId),
          eq(sessionTurnSandboxExecutions.attemptEpoch, BigInt(scope.sandboxAttempt.attemptEpoch)),
          eq(sessionTurnSandboxExecutions.state, "finalizing"),
        ),
      )
      .for("share");
    if (!execution) throw new ConflictError("workspace finalizer has been superseded", "workspace_writer_superseded");
    return;
  }
  await requireWorkspaceWriter(
    tx,
    scope.sessionId,
    scope.sandboxAttempt,
    () => new ConflictError("sandbox workspace writer has been superseded", "workspace_writer_superseded"),
  );
}

async function recordWorkspaceEffect(
  tx: ChatTransaction,
  input: FileScope,
  operation: "create" | "update" | "delete",
  before: SessionFile | null,
  after: SessionFile | null,
): Promise<void> {
  if (!input.workspaceEffect) return;
  if (!input.sandboxAttempt) throw new Error("workspace effect requires a sandbox attempt");
  if (
    !/^[a-f0-9]{64}$/u.test(input.workspaceEffect.id) ||
    (input.workspaceEffect.callId && input.workspaceEffect.callId.length > 128)
  ) {
    throw new RequestError("invalid workspace effect identity");
  }
  const file = after ?? before;
  if (!file) throw new Error("workspace effect requires a file revision");
  const values = {
    id: input.workspaceEffect.id,
    sessionId: input.sessionId,
    turnId: input.sandboxAttempt.runId,
    attemptEpoch: BigInt(input.sandboxAttempt.attemptEpoch),
    producer: input.workspaceEffect.producer,
    callId: input.workspaceEffect.callId ?? null,
    operation,
    fileId: file.id,
    workspacePath: file.workspace_path,
    baseRevisionId: before?.revision_id ?? null,
    resultRevisionId: after?.revision_id ?? null,
    basePathGeneration: before == null ? null : BigInt(before.path_generation),
    resultPathGeneration:
      operation === "delete" ? BigInt(file.path_generation + 1) : after == null ? null : BigInt(after.path_generation),
    createdAt: new Date(),
  };
  await tx
    .insert(sessionWorkspaceEffects)
    .values(values)
    .onConflictDoNothing({
      target: [sessionWorkspaceEffects.sessionId, sessionWorkspaceEffects.turnId, sessionWorkspaceEffects.id],
    });
  const [stored] = await tx
    .select()
    .from(sessionWorkspaceEffects)
    .where(
      and(
        eq(sessionWorkspaceEffects.sessionId, values.sessionId),
        eq(sessionWorkspaceEffects.turnId, values.turnId),
        eq(sessionWorkspaceEffects.id, values.id),
      ),
    );
  if (
    !stored ||
    stored.sessionId !== values.sessionId ||
    stored.attemptEpoch !== values.attemptEpoch ||
    stored.producer !== values.producer ||
    stored.callId !== values.callId ||
    stored.operation !== values.operation ||
    stored.fileId !== values.fileId ||
    stored.workspacePath !== values.workspacePath ||
    stored.baseRevisionId !== values.baseRevisionId ||
    stored.resultRevisionId !== values.resultRevisionId ||
    stored.basePathGeneration !== values.basePathGeneration ||
    stored.resultPathGeneration !== values.resultPathGeneration
  ) {
    throw new ConflictError("workspace effect identity was already used for a different file mutation");
  }
}

export async function listSessionFiles(
  scope: FileScope,
  db: Pick<ChatTransaction, "select"> = getDb(),
  prefix?: string,
): Promise<SessionFile[]> {
  const rows = await db
    .select({ file: sessionFiles })
    .from(sessionFiles)
    .innerJoin(sessions, eq(sessions.id, sessionFiles.sessionId))
    .where(
      and(
        scopeCondition(scope),
        eq(sessionFiles.workspaceState, "live"),
        prefix ? sql`starts_with(${sessionFiles.workspacePath}, ${prefix})` : undefined,
      ),
    )
    .orderBy(asc(sessionFiles.createdAt), asc(sessionFiles.id));
  return rows.map(({ file }) => toSessionFile(file));
}

async function readSessionFile(
  sessionId: string,
  fileId: string,
  scope: SQL,
  db: Pick<ChatTransaction, "select">,
): Promise<SessionFile> {
  const [row] = await db
    .select()
    .from(sessionFiles)
    .where(and(eq(sessionFiles.id, fileId), scope));
  if (!row) throw new NotFoundError(`file ${fileId} not found in session ${sessionId}`);
  const file = toSessionFile(row);
  return file.session_id === sessionId ? file : { ...file, session_id: sessionId, editable: false };
}

export function getSessionFile(sessionId: string, fileId: string, db: Pick<ChatTransaction, "select"> = getDb()) {
  return readSessionFile(sessionId, fileId, eq(sessionFiles.sessionId, sessionId), db);
}

// The conversation viewer can read a child publication, never its private
// workspace or a later unpublished revision. Writes and model inputs stay local.
function publishedByChild(sessionId: string) {
  return sql`${sessionFiles.sessionId} IN (
    WITH RECURSIVE tree(id) AS (
      SELECT ${sessionId}::text WHERE NOT EXISTS (
        SELECT 1 FROM session_child_sessions parent WHERE parent.id = ${sessionId}
      )
      UNION
      SELECT edge.id FROM session_child_sessions edge JOIN tree ON tree.id = edge.session_id
      WHERE edge.owner_type = 'task' AND NOT EXISTS (
        SELECT 1 FROM session_child_sessions other
        WHERE other.id = edge.id AND other.session_id <> edge.session_id
      )
    )
    SELECT id FROM tree WHERE id <> ${sessionId}
  ) AND EXISTS (
    SELECT 1 FROM session_artifact_occurrences publication
    WHERE publication.session_id = ${sessionFiles.sessionId}
      AND publication.file_id = ${sessionFiles.id}
      AND publication.asset_id = ${sessionFiles.assetId}
      AND publication.revision_id = ${sessionFiles.revisionId}
      AND publication.workspace_path = ${sessionFiles.workspacePath}
  )`;
}

export function getSessionFileForPreview(sessionId: string, fileId: string) {
  return readSessionFile(
    sessionId,
    fileId,
    or(eq(sessionFiles.sessionId, sessionId), publishedByChild(sessionId))!,
    getDb(),
  );
}

// Resolve a report's relative image against its live workspace directory.
// A published child file grants access to that file alone, never its siblings.
export async function getReportImageForPreview(
  sessionId: string,
  reportId: string,
  revisionId: string,
  relative: string,
) {
  const report = await getSessionFile(sessionId, reportId);
  if (report.revision_id !== revisionId)
    throw new ConflictError("session file changed while loading", "file_content_conflict");
  const path = report.workspace_path;
  const target = path.slice(0, path.lastIndexOf("/") + 1) + relative;
  if (
    report.workspace_state !== "live" ||
    !path.startsWith("/workspace/work/") ||
    !/\.(?:md|markdown|html?)$/iu.test(path) ||
    !/\.(?:png|jpe?g|webp|gif)$/iu.test(relative) ||
    relative.split("/").some((part) => !part || part.startsWith(".")) ||
    /[?#:]/u.test(relative) ||
    !isValidWorkspacePath(target)
  )
    throw new NotFoundError("report image not found");
  const [image] = await getDb()
    .select()
    .from(sessionFiles)
    .where(
      and(
        eq(sessionFiles.sessionId, sessionId),
        eq(sessionFiles.workspacePath, target),
        eq(sessionFiles.workspaceState, "live"),
      ),
    );
  if (!image || !/^image\/(?:png|jpeg|webp|gif)$/iu.test(image.mediaType))
    throw new NotFoundError("report image not found");
  return toSessionFile(image);
}

// Only already-published, current revisions can back a new root workspace file.
export async function listPublishedChildFiles(sessionId: string) {
  const rows = await getDb()
    .select()
    .from(sessionFiles)
    .where(and(eq(sessionFiles.workspaceState, "live"), publishedByChild(sessionId)));
  return rows.map(toSessionFile);
}

export async function getSessionAttachment(sessionId: string, fileId: string, db?: Pick<ChatTransaction, "select">) {
  const file = await getSessionFile(sessionId, fileId, db);
  if (!file.workspace_path.startsWith(ATTACHMENT_ROOT) || file.workspace_state !== "live")
    throw new NotFoundError("session attachment not found");
  return file;
}

export async function publishSessionFile(
  input: FileScope & {
    assetId: string;
    revisionId: string;
    title: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    idempotencyKey: string;
    workspacePath: string;
    checkedOut?: boolean;
    writerType?: "user" | "agent";
    writerId?: string;
  },
): Promise<SessionFile> {
  const db = getDb();
  if (
    input.workspacePath.startsWith("/workspace/sources/") &&
    !(input.writerType === "user" && input.workspacePath.startsWith(ATTACHMENT_ROOT))
  ) {
    throw new RequestError("reserved attachment path");
  }
  if (!isValidWorkspacePath(input.workspacePath)) throw new RequestError("invalid session workspace path");
  return db.transaction(async (tx) => {
    await lockFileWriter(tx, input);
    const [existing] = await tx
      .select()
      .from(sessionFiles)
      .where(and(eq(sessionFiles.sessionId, input.sessionId), eq(sessionFiles.idempotencyKey, input.idempotencyKey)));
    if (existing) {
      if (
        existing.assetId !== input.assetId ||
        existing.revisionId !== input.revisionId ||
        existing.title !== input.title ||
        existing.filename !== input.filename ||
        existing.mediaType !== input.mediaType ||
        existing.sizeBytes !== input.sizeBytes ||
        existing.sha256 !== input.sha256 ||
        existing.workspacePath !== input.workspacePath
      ) {
        throw new ConflictError("file idempotency key was already used for different content");
      }
      const file = toSessionFile(existing);
      await recordWorkspaceEffect(tx, input, "create", null, file);
      await recordArtifactOccurrence(tx, input, file);
      if (input.sandboxAttempt && input.checkedOut !== false)
        await recordWorkspaceCheckout(input.sessionId, input.sandboxAttempt, file, tx);
      return file;
    }

    const now = new Date();
    const [row] = await tx
      .insert(sessionFiles)
      .values({
        id: randomBytes(16).toString("hex"),
        sessionId: input.sessionId,
        assetId: input.assetId,
        revisionId: input.revisionId,
        title: input.title,
        filename: input.filename,
        workspacePath: input.workspacePath,
        mediaType: input.mediaType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        updatedAt: now,
        contentGeneration: 1n,
        contentEtag: newContentEtag(),
        lastWriterType: input.writerType ?? "agent",
        lastWriterId: input.writerId ?? null,
      })
      .returning();
    if (!row) throw new Error("session file insert returned no row");
    await tx.insert(assetClaimIntents).values({
      ownerType: "session_file",
      ownerId: row.id,
      slot: "source",
      assetId: input.assetId,
      revisionId: input.revisionId,
      kind: "strong",
      generation: 1n,
      desiredState: "active",
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await tx
      .update(sessions)
      .set({
        updatedAt: now,
      })
      .where(eq(sessions.id, input.sessionId));
    const file = toSessionFile(row);
    await recordWorkspaceEffect(tx, input, "create", null, file);
    await recordArtifactOccurrence(tx, input, file);
    if (input.sandboxAttempt && input.checkedOut !== false)
      await recordWorkspaceCheckout(input.sessionId, input.sandboxAttempt, file, tx);
    return file;
  });
}

export interface SessionFileSaveCandidate {
  assetId: string;
  revisionId: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

export type SessionFileSaveInput = FileScope & {
  fileId: string;
  expectedEtag: string;
  contentSha256: string;
  operationId: string;
  writerType: "user" | "agent";
  writerId: string;
  workspacePath?: string;
  expectedPathGeneration?: number;
};

type SavePreparation =
  | { kind: "done"; file: SessionFile }
  | { kind: "conflict"; currentEtag: string }
  | { kind: "in_progress" }
  | {
      kind: "upload";
      file: SessionFile;
      storageIdempotencyKey: string;
      storageClaimGeneration: number;
    };

function operationCondition(input: SessionFileSaveInput) {
  return and(
    eq(sessionFileSaveOperations.sessionId, input.sessionId),
    eq(sessionFileSaveOperations.operationId, input.operationId),
  );
}

function operationMatches(
  operation: typeof sessionFileSaveOperations.$inferSelect,
  input: SessionFileSaveInput,
): boolean {
  return (
    operation.fileId === input.fileId &&
    operation.expectedEtag === input.expectedEtag &&
    operation.contentSha256 === input.contentSha256 &&
    operation.operationType === "update" &&
    operation.writerType === input.writerType &&
    operation.writerId === input.writerId &&
    operation.workspacePath === (input.workspacePath ?? null) &&
    operation.expectedPathGeneration ===
      (input.expectedPathGeneration == null ? null : BigInt(input.expectedPathGeneration))
  );
}

function assertSaveInput(input: SessionFileSaveInput): void {
  if (
    !/^"[a-f0-9]{32}"$/.test(input.expectedEtag) ||
    !/^[a-f0-9]{64}$/.test(input.contentSha256) ||
    input.operationId.length < 1 ||
    input.operationId.length > 80 ||
    input.writerId.length < 1 ||
    input.writerId.length > 128 ||
    (input.workspacePath !== undefined && !isValidWorkspacePath(input.workspacePath)) ||
    (input.expectedPathGeneration !== undefined &&
      (!Number.isSafeInteger(input.expectedPathGeneration) || input.expectedPathGeneration < 1))
  ) {
    throw new RequestError("invalid session file save input");
  }
}

async function prepareSessionFileSave(input: SessionFileSaveInput): Promise<SavePreparation> {
  assertSaveInput(input);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 2 * 60_000);
  return getDb().transaction(async (tx) => {
    await lockFileSave(tx, input);
    const [row] = await tx
      .select()
      .from(sessionFiles)
      .where(and(eq(sessionFiles.id, input.fileId), eq(sessionFiles.sessionId, input.sessionId)))
      .for("update");
    if (!row) throw new NotFoundError(`file ${input.fileId} not found in session ${input.sessionId}`);
    if (row.workspacePath.startsWith(ATTACHMENT_ROOT)) throw new RequestError("attachments are read-only");
    const workspacePersistence = input.workspacePath !== undefined && input.expectedPathGeneration !== undefined;
    if (!workspacePersistence && !isEditableSessionFile(row.filename, row.mediaType)) {
      throw new RequestError("session file is not editable text");
    }
    if (!workspacePersistence) assertEditableFileSize(row.sizeBytes);
    if (
      workspacePersistence &&
      (row.workspaceState !== "live" ||
        row.workspacePath !== input.workspacePath ||
        row.pathGeneration !== BigInt(input.expectedPathGeneration!))
    ) {
      throw new ConflictError("workspace file path generation changed", "file_content_conflict");
    }

    const [operation] = await tx
      .select()
      .from(sessionFileSaveOperations)
      .where(operationCondition(input))
      .for("update");
    if (operation) {
      if (!operationMatches(operation, input)) {
        throw new ConflictError(
          "file save operation id was already used for a different request",
          "file_save_operation_conflict",
        );
      }
      if (operation.status === "succeeded" && operation.resultJson) {
        return { kind: "done", file: operation.resultJson as unknown as SessionFile };
      }
      if (operation.status === "conflict") {
        return { kind: "conflict", currentEtag: formatContentEtag(row.contentEtag) };
      }
      if (operation.leaseUntil && operation.leaseUntil > now) return { kind: "in_progress" };
      await tx.update(sessionFileSaveOperations).set({ leaseUntil, updatedAt: now }).where(operationCondition(input));
    } else {
      await tx.insert(sessionFileSaveOperations).values({
        sessionId: input.sessionId,
        operationId: input.operationId,
        fileId: input.fileId,
        expectedEtag: input.expectedEtag,
        contentSha256: input.contentSha256,
        operationType: "update",
        workspacePath: input.workspacePath ?? null,
        expectedPathGeneration: input.expectedPathGeneration == null ? null : BigInt(input.expectedPathGeneration),
        writerType: input.writerType,
        writerId: input.writerId,
        status: "pending",
        leaseUntil,
        resultJson: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    const current = toSessionFile(row);
    if (current.etag !== input.expectedEtag) {
      await tx
        .update(sessionFileSaveOperations)
        .set({ status: "conflict", leaseUntil: null, updatedAt: now })
        .where(operationCondition(input));
      return { kind: "conflict", currentEtag: current.etag };
    }
    if (row.sha256 === input.contentSha256) {
      await recordArtifactOccurrence(tx, input, current);
      await tx
        .update(sessionFileSaveOperations)
        .set({ status: "succeeded", leaseUntil: null, resultJson: { ...current }, updatedAt: now })
        .where(operationCondition(input));
      return { kind: "done", file: current };
    }
    const storageClaimGeneration = Number(row.contentGeneration);
    if (!Number.isSafeInteger(storageClaimGeneration) || storageClaimGeneration < 1) {
      throw new Error("session file content generation is outside the supported range");
    }
    return {
      kind: "upload",
      file: current,
      storageIdempotencyKey: `session-file-save:${input.fileId}:${input.operationId}`,
      storageClaimGeneration,
    };
  });
}

async function releaseSaveOperationLease(input: SessionFileSaveInput): Promise<void> {
  await getDb()
    .update(sessionFileSaveOperations)
    .set({ leaseUntil: null, updatedAt: new Date() })
    .where(and(operationCondition(input), eq(sessionFileSaveOperations.status, "pending")));
}

function throwPreparationFailure(preparation: Extract<SavePreparation, { kind: "conflict" | "in_progress" }>): never {
  if (preparation.kind === "in_progress") {
    throw new ConflictError("file save operation is already in progress", "file_save_in_progress");
  }
  throw new ConflictError("session file changed since it was read", "file_content_conflict", {
    current_etag: preparation.currentEtag,
  });
}

export async function saveSessionFile(
  input: SessionFileSaveInput,
  upload: (
    idempotencyKey: string,
    file: SessionFile,
    claim: { ownerType: "session_file"; ownerId: string; slot: "source"; generation: number },
  ) => Promise<SessionFileSaveCandidate>,
): Promise<SessionFile> {
  const preparation = await prepareSessionFileSave(input);
  if (preparation.kind === "done") return preparation.file;
  if (preparation.kind !== "upload") throwPreparationFailure(preparation);

  let candidate: SessionFileSaveCandidate;
  try {
    candidate = await upload(preparation.storageIdempotencyKey, preparation.file, {
      ownerType: "session_file",
      ownerId: preparation.file.id,
      slot: "source",
      generation: preparation.storageClaimGeneration,
    });
  } catch (error) {
    await releaseSaveOperationLease(input).catch(() => {});
    throw error;
  }
  if (
    !candidate.assetId ||
    candidate.assetId !== preparation.file.asset_id ||
    !candidate.revisionId ||
    candidate.filename !== preparation.file.filename ||
    (input.workspacePath === undefined && !isEditableSessionFile(candidate.filename, candidate.mediaType)) ||
    candidate.sizeBytes < 0 ||
    candidate.sha256 !== input.contentSha256
  ) {
    await releaseSaveOperationLease(input);
    throw new RequestError("storage returned invalid session file content metadata");
  }
  if (input.workspacePath === undefined) assertEditableFileSize(candidate.sizeBytes);

  const outcome = await getDb().transaction(async (tx) => {
    await lockFileSave(tx, input);
    const [row] = await tx
      .select()
      .from(sessionFiles)
      .where(and(eq(sessionFiles.id, input.fileId), eq(sessionFiles.sessionId, input.sessionId)))
      .for("update");
    if (!row) throw new NotFoundError(`file ${input.fileId} not found in session ${input.sessionId}`);
    const [operation] = await tx
      .select()
      .from(sessionFileSaveOperations)
      .where(operationCondition(input))
      .for("update");
    if (!operation || !operationMatches(operation, input)) {
      throw new ConflictError("file save operation is unavailable", "file_save_operation_conflict");
    }
    if (operation.status === "succeeded" && operation.resultJson) {
      return { kind: "done" as const, file: operation.resultJson as unknown as SessionFile };
    }
    if (
      operation.status === "conflict" ||
      formatContentEtag(row.contentEtag) !== input.expectedEtag ||
      (input.workspacePath !== undefined &&
        (row.workspaceState !== "live" ||
          row.workspacePath !== input.workspacePath ||
          row.pathGeneration !== BigInt(input.expectedPathGeneration!)))
    ) {
      await tx
        .update(sessionFileSaveOperations)
        .set({ status: "conflict", leaseUntil: null, updatedAt: new Date() })
        .where(operationCondition(input));
      return { kind: "conflict" as const, currentEtag: formatContentEtag(row.contentEtag) };
    }

    const now = new Date();
    const nextGeneration = row.contentGeneration + 1n;
    const [updated] = await tx
      .update(sessionFiles)
      .set({
        revisionId: candidate.revisionId,
        sizeBytes: candidate.sizeBytes,
        sha256: candidate.sha256,
        updatedAt: now,
        contentGeneration: nextGeneration,
        contentEtag: newContentEtag(),
        lastWriterType: input.writerType,
        lastWriterId: input.writerId,
      })
      .where(eq(sessionFiles.id, input.fileId))
      .returning();
    if (!updated) throw new Error("session file update returned no row");
    const file = toSessionFile(updated);
    await recordWorkspaceEffect(tx, input, "update", toSessionFile(row), file);
    await recordArtifactOccurrence(tx, input, file);
    const claimRows = await tx
      .update(assetClaimIntents)
      .set({
        revisionId: candidate.revisionId,
        generation: nextGeneration,
        desiredState: "active",
        deliveredAt: null,
        attemptCount: 0,
        nextAttemptAt: now,
        leaseUntil: null,
        stateVersion: sql`${assetClaimIntents.stateVersion} + 1`,
        lastError: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(assetClaimIntents.ownerType, "session_file"),
          eq(assetClaimIntents.ownerId, input.fileId),
          eq(assetClaimIntents.slot, "source"),
        ),
      )
      .returning({ ownerId: assetClaimIntents.ownerId });
    if (claimRows.length !== 1) throw new Error("session file claim intent is missing");
    await tx.update(sessions).set({ updatedAt: now }).where(eq(sessions.id, input.sessionId));
    await tx
      .update(sessionFileSaveOperations)
      .set({ status: "succeeded", leaseUntil: null, resultJson: { ...file }, updatedAt: now })
      .where(operationCondition(input));
    if (input.sandboxAttempt) await recordWorkspaceCheckout(input.sessionId, input.sandboxAttempt, file, tx);
    return { kind: "done" as const, file };
  });
  if (outcome.kind === "conflict") throwPreparationFailure(outcome);
  return outcome.file;
}

export async function deleteWorkspaceSessionFile(
  input: FileScope & {
    fileId: string;
    workspacePath: string;
    expectedPathGeneration: number;
    expectedEtag: string;
    writerId: string;
  },
): Promise<void> {
  if (input.workspacePath.startsWith(ATTACHMENT_ROOT)) throw new RequestError("attachments are read-only");
  if (!isValidWorkspacePath(input.workspacePath) || !Number.isSafeInteger(input.expectedPathGeneration)) {
    throw new RequestError("invalid workspace deletion input");
  }
  await getDb().transaction(async (tx) => {
    await lockFileWriter(tx, input);
    const [row] = await tx
      .select()
      .from(sessionFiles)
      .where(and(eq(sessionFiles.id, input.fileId), eq(sessionFiles.sessionId, input.sessionId)))
      .for("update");
    if (!row) throw new NotFoundError(`file ${input.fileId} not found in session ${input.sessionId}`);
    if (row.workspaceState === "deleted" && row.pathGeneration > BigInt(input.expectedPathGeneration)) return;
    if (
      row.workspaceState !== "live" ||
      row.workspacePath !== input.workspacePath ||
      row.pathGeneration !== BigInt(input.expectedPathGeneration) ||
      formatContentEtag(row.contentEtag) !== input.expectedEtag
    ) {
      throw new ConflictError("workspace file changed before deletion", "file_content_conflict");
    }
    const now = new Date();
    const file = toSessionFile(row);
    await tx
      .update(sessionFiles)
      .set({
        workspaceState: "deleted",
        pathGeneration: row.pathGeneration + 1n,
        updatedAt: now,
        lastWriterType: "agent",
        lastWriterId: input.writerId,
      })
      .where(eq(sessionFiles.id, input.fileId));
    await recordWorkspaceEffect(tx, input, "delete", file, null);
    await tx.update(sessions).set({ updatedAt: now }).where(eq(sessions.id, input.sessionId));
  });
}

async function recordArtifactOccurrence(tx: ChatTransaction, input: FileScope, file: SessionFile): Promise<void> {
  const publication = input.publication;
  if (!publication) return;
  if (!input.sandboxAttempt) throw new Error("artifact occurrence requires a sandbox attempt");
  if (
    !/^[a-f0-9]{32}$/u.test(publication.occurrenceId) ||
    publication.callId.length < 1 ||
    publication.callId.length > 128 ||
    !Number.isSafeInteger(publication.artifactIndex) ||
    publication.artifactIndex < 0
  ) {
    throw new RequestError("invalid artifact occurrence identity");
  }
  await tx
    .insert(sessionArtifactOccurrences)
    .values({
      id: publication.occurrenceId,
      sessionId: input.sessionId,
      turnId: input.sandboxAttempt!.runId,
      attemptEpoch: BigInt(input.sandboxAttempt!.attemptEpoch),
      callId: publication.callId,
      artifactIndex: publication.artifactIndex,
      fileId: file.id,
      assetId: file.asset_id,
      revisionId: file.revision_id,
      sha256: file.sha256,
      workspacePath: file.workspace_path,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: sessionArtifactOccurrences.id });
  const [stored] = await tx
    .select()
    .from(sessionArtifactOccurrences)
    .where(eq(sessionArtifactOccurrences.id, publication.occurrenceId));
  if (
    !stored ||
    stored.sessionId !== input.sessionId ||
    stored.turnId !== input.sandboxAttempt!.runId ||
    stored.attemptEpoch !== BigInt(input.sandboxAttempt!.attemptEpoch) ||
    stored.callId !== publication.callId ||
    stored.artifactIndex !== publication.artifactIndex ||
    stored.fileId !== file.id ||
    stored.assetId !== file.asset_id ||
    stored.revisionId !== file.revision_id ||
    stored.sha256 !== file.sha256 ||
    stored.workspacePath !== file.workspace_path
  ) {
    throw new ConflictError("artifact occurrence identity was already used for a different revision");
  }
}

export async function releaseSessionFileClaims(tx: ChatTransaction, sessionIds: readonly string[]): Promise<void> {
  const rows = await tx
    .select({ id: sessionFiles.id })
    .from(sessionFiles)
    .where(inArray(sessionFiles.sessionId, [...sessionIds]))
    .for("update");
  if (rows.length === 0) return;
  const now = new Date();
  await tx
    .update(assetClaimIntents)
    .set({
      desiredState: "released",
      deliveredAt: null,
      attemptCount: 0,
      nextAttemptAt: now,
      leaseUntil: null,
      stateVersion: sql`${assetClaimIntents.stateVersion} + 1`,
      lastError: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(assetClaimIntents.ownerType, "session_file"),
        inArray(
          assetClaimIntents.ownerId,
          rows.map((row) => row.id),
        ),
      ),
    );
}

/** The source Session lock fences workspace edits until the new owners and
 * their exact-revision claims commit with the imported transcript. */
export async function forkSessionFileRows(
  sql: postgres.TransactionSql,
  sourceId: string,
  targetId: string,
  publicationIds: readonly string[],
) {
  // Lock authorized child revisions before copying them. A fork must never
  // promote an unrelated file or a later, unpublished child edit.
  const authorized = publicationIds.length
    ? getDb()
        .select({ id: sessionFiles.id })
        .from(sessionFiles)
        .where(and(inArray(sessionFiles.id, [...publicationIds]), publishedByChild(sourceId)))
        .for("share")
        .toSQL()
    : undefined;
  const children = authorized ? await sql.unsafe<{ id: string }[]>(authorized.sql, authorized.params.map(String)) : [];
  const childIds = children.map(({ id }) => id);
  if (childIds.length !== new Set(publicationIds).size) throw new ConflictError("分支文件快照不完整");

  const rows = await sql<
    {
      source_id: string;
      id: string;
      content_etag: string;
    }[]
  >`
    WITH originals AS MATERIALIZED (
      SELECT f.id,f.workspace_path,f.asset_id,f.revision_id,f.workspace_state, replace(gen_random_uuid()::text, '-', '') AS new_id
      FROM session_files f WHERE f.session_id = ${sourceId}
    ), delegated AS MATERIALIZED (
      SELECT f.id, COALESCE(matched.new_id, replace(gen_random_uuid()::text, '-', '')) AS new_id,
        matched.new_id IS NULL AS detached
      FROM session_files f
      LEFT JOIN LATERAL (
        SELECT new_id FROM originals o
        WHERE o.workspace_path = f.workspace_path AND o.asset_id = f.asset_id AND o.revision_id = f.revision_id
        ORDER BY (o.workspace_state = 'live') DESC, o.id LIMIT 1
      ) matched ON true
      WHERE f.id = ANY(${childIds}::varchar[])
    ), sources AS (
      SELECT id, new_id, workspace_state FROM originals
      UNION ALL
      -- An older publication remains addressable by ID, outside the live workspace.
      SELECT id, new_id, 'deleted' FROM delegated WHERE detached
    ), copies AS (
      INSERT INTO session_files (
        id, session_id, asset_id, revision_id, title, filename, workspace_path, workspace_state, path_generation,
        media_type, size_bytes, sha256, idempotency_key, created_at, updated_at, content_generation, content_etag,
        last_writer_type, last_writer_id
      )
      SELECT s.new_id, ${targetId}, f.asset_id, f.revision_id, f.title, f.filename, f.workspace_path, s.workspace_state,
        f.path_generation, f.media_type, f.size_bytes, f.sha256, 'fork:' || f.id, now(), now(), 1,
        replace(gen_random_uuid()::text, '-', ''), f.last_writer_type, f.last_writer_id
      FROM sources s JOIN session_files f ON f.id = s.id RETURNING id, asset_id, revision_id, content_etag
    ), claims AS (
      INSERT INTO asset_claim_intents (
        owner_type, owner_id, slot, asset_id, revision_id, kind, generation, desired_state, next_attempt_at,
        created_at, updated_at
      )
      SELECT 'session_file', id, 'source', asset_id, revision_id, 'strong', 1, 'active', now(), now(), now()
      FROM copies
    )
    SELECT refs.id AS source_id, copies.id, copies.content_etag FROM copies JOIN (
      SELECT id, new_id FROM originals UNION ALL SELECT id, new_id FROM delegated
    ) refs ON copies.id = refs.new_id
  `;
  return new Map(rows.map((row) => [row.source_id, { file_id: row.id, etag: formatContentEtag(row.content_etag) }]));
}
