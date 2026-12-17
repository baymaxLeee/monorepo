import { StoredRuntimeSession } from "@repo/runtime-core";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";

import { ConflictError, NotFoundError } from "../../application/errors.js";
import type { SessionRecord } from "../../application/session-runtime.js";
import { ATTACHMENT_ROOT } from "../../application/workspace-paths.js";
import { getDb } from "./index.js";
import {
  sessionModelRuns,
  sessionSettings,
  sessionTurnAttempts,
  sessionTurnLeases,
  sessionTurnSandboxExecutions,
  sessions,
} from "./schema.js";
import { listSessionFiles, releaseSessionFileClaims } from "./session-files.js";
import { PostgresRuntimeSessionJournal } from "./session-journal.js";

export const journal = new PostgresRuntimeSessionJournal();
export function runtimeSession(sessionId: string): StoredRuntimeSession {
  return new StoredRuntimeSession(sessionId, journal);
}

export async function getSessionTitles(ids: string[]): Promise<Record<string, string | null>> {
  const rows = await getDb()
    .select({ id: sessions.id, title: sessions.title })
    .from(sessions)
    .where(inArray(sessions.id, ids));
  return Object.fromEntries(rows.map(({ id, title }) => [id, title]));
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

export async function findStoredChild(id: string) {
  const [record] = await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.id, id));
  return record ? runtimeSession(id) : null;
}

export async function listProviderSettings(sessionId: string) {
  const settings = await getDb()
    .select({ revision: sessionSettings.revision, providerId: sessionSettings.providerId })
    .from(sessionSettings)
    .where(eq(sessionSettings.sessionId, sessionId));
  return settings;
}
export async function latestAttempt(sessionId: string) {
  return getDb()
    .select({ turnId: sessionTurnAttempts.turnId, attemptEpoch: sessionTurnAttempts.attemptEpoch })
    .from(sessionTurnAttempts)
    .where(eq(sessionTurnAttempts.sessionId, sessionId))
    .orderBy(desc(sessionTurnAttempts.startedAt))
    .limit(1);
}
export async function listAttachments(sessionId: string) {
  return listSessionFiles({ sessionId }, getDb(), ATTACHMENT_ROOT);
}
export async function liveAttempt(sessionId: string) {
  const [live] = await getDb()
    .select()
    .from(sessionTurnLeases)
    .where(and(eq(sessionTurnLeases.sessionId, sessionId), sql`${sessionTurnLeases.expiresAt}>clock_timestamp()`));
  return live;
}
export async function deleteClosedTree(sessionId: string, closed: string[]) {
  await getDb().transaction(async (tx) => {
    const members = await tx
      .select({ id: sessions.id, status: sessions.status })
      .from(sessions)
      .where(inArray(sessions.id, closed))
      .orderBy(asc(sessions.id))
      .for("update");
    if (members.length !== closed.length) throw new NotFoundError(`session tree ${sessionId} changed during deletion`);
    if (members.some((row) => row.status !== "ended"))
      throw new ConflictError("session tree is still active", "active_run_exists");
    const [lease] = await tx
      .select()
      .from(sessionTurnLeases)
      .where(and(inArray(sessionTurnLeases.sessionId, closed), sql`${sessionTurnLeases.expiresAt}>clock_timestamp()`))
      .limit(1)
      .for("update");
    if (lease)
      throw new ConflictError("session tree still has an active owner", "active_run_exists", { run_id: lease.turnId });
    const [busy] = await tx
      .select({ id: sessionTurnSandboxExecutions.sessionId })
      .from(sessionTurnSandboxExecutions)
      .where(
        and(
          inArray(sessionTurnSandboxExecutions.sessionId, closed),
          ne(sessionTurnSandboxExecutions.state, "released"),
        ),
      )
      .limit(1);
    if (busy) throw new ConflictError("session workspace cleanup is pending", "workspace_busy");
    await releaseSessionFileClaims(tx, closed);
    await tx.delete(sessions).where(inArray(sessions.id, closed));
  });
}
export async function feedbackModel(sessionId: string, messageId: string) {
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
  return modelRun;
}
