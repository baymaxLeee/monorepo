import type { AuthorizationMode } from "@repo/agent-runtime";
import { and, desc, eq } from "drizzle-orm";

import type { ReasoningEffort } from "../provider/provider-model.js";
import type { getDb } from "./index.js";
import { threadSettings, threads, turnAttempts } from "./schema.js";

export interface ThreadSettingsSnapshot {
  revision: bigint;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  authorizationMode: AuthorizationMode;
}

type NonModelSettingsPatch = Partial<Pick<ThreadSettingsSnapshot, "reasoningEffort" | "authorizationMode">>;

export type ThreadSettingsPatch = NonModelSettingsPatch &
  ({ providerId?: never; model?: never } | { providerId: string; model: string });

export type ThreadSettingsTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export function mergeThreadSettings(
  current: ThreadSettingsSnapshot,
  patch: ThreadSettingsPatch,
): Omit<ThreadSettingsSnapshot, "revision"> {
  return {
    providerId: patch.providerId ?? current.providerId,
    model: patch.model ?? current.model,
    reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort,
    authorizationMode: patch.authorizationMode ?? current.authorizationMode,
  };
}

export function sameThreadSettings(
  left: Omit<ThreadSettingsSnapshot, "revision">,
  right: Omit<ThreadSettingsSnapshot, "revision">,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort &&
    left.authorizationMode === right.authorizationMode
  );
}

export async function readThreadSettings(
  tx: ThreadSettingsTransaction,
  threadId: string,
  revision: bigint,
): Promise<ThreadSettingsSnapshot> {
  const [row] = await tx
    .select()
    .from(threadSettings)
    .where(and(eq(threadSettings.threadId, threadId), eq(threadSettings.revision, revision)));
  if (!row) throw new Error(`thread ${threadId} settings revision ${revision} does not exist`);
  return {
    revision: row.revision,
    providerId: row.providerId,
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    authorizationMode: row.authorizationMode as AuthorizationMode,
  };
}

async function appendSettingsCheckpoint(
  tx: ThreadSettingsTransaction,
  threadId: string,
  value: Omit<ThreadSettingsSnapshot, "revision">,
  now: Date,
): Promise<ThreadSettingsSnapshot> {
  const [latest] = await tx
    .select({ revision: threadSettings.revision })
    .from(threadSettings)
    .where(eq(threadSettings.threadId, threadId))
    .orderBy(desc(threadSettings.revision))
    .limit(1);
  const revision = (latest?.revision ?? 0n) + 1n;
  await tx.insert(threadSettings).values({ threadId, revision, ...value, createdAt: now });
  return { revision, ...value };
}

/** Update only the settings pointer used when admitting a future Turn. */
export async function updateCurrentThreadSettings(
  tx: ThreadSettingsTransaction,
  thread: Pick<typeof threads.$inferSelect, "id" | "currentSettingsRevision">,
  patch: ThreadSettingsPatch,
  now: Date,
): Promise<{ settings: ThreadSettingsSnapshot; changed: boolean }> {
  const current = await readThreadSettings(tx, thread.id, thread.currentSettingsRevision);
  const next = mergeThreadSettings(current, patch);
  if (sameThreadSettings(current, next)) return { settings: current, changed: false };
  const settings = await appendSettingsCheckpoint(tx, thread.id, next, now);
  await tx
    .update(threads)
    .set({ currentSettingsRevision: settings.revision, updatedAt: now })
    .where(eq(threads.id, thread.id));
  return { settings, changed: true };
}

/** Update only the later-step pointer of one exact physical Turn attempt. */
export async function updateAttemptNextStepSettings(
  tx: ThreadSettingsTransaction,
  attempt: Pick<typeof turnAttempts.$inferSelect, "threadId" | "turnId" | "attemptEpoch" | "nextSettingsRevision">,
  patch: ThreadSettingsPatch,
  now: Date,
): Promise<{ settings: ThreadSettingsSnapshot; changed: boolean }> {
  const current = await readThreadSettings(tx, attempt.threadId, attempt.nextSettingsRevision);
  const next = mergeThreadSettings(current, patch);
  if (sameThreadSettings(current, next)) return { settings: current, changed: false };
  const settings = await appendSettingsCheckpoint(tx, attempt.threadId, next, now);
  await tx
    .update(turnAttempts)
    .set({ nextSettingsRevision: settings.revision })
    .where(and(eq(turnAttempts.turnId, attempt.turnId), eq(turnAttempts.attemptEpoch, attempt.attemptEpoch)));
  return { settings, changed: true };
}
