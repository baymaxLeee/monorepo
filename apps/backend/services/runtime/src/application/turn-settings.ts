import type { AuthorizationMode } from "@repo/agent-runtime";
import { and, eq } from "drizzle-orm";

import type { ReasoningEffort } from "#runtime/provider-model";

import { getDb } from "../infrastructure/persistence/index.js";
import { sessionTurnAttempts, sessionTurnLeases } from "../infrastructure/persistence/schema.js";
import { PostgresRuntimeSessionJournal } from "../infrastructure/persistence/session-journal.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { publishModelRunSettings, type ModelRunSettings } from "./model-run-settings.js";
import { getSessionRecord } from "./session-runtime.js";

export interface SessionSettingsPatch {
  providerId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  authorizationMode?: AuthorizationMode;
}
export type UpdateTurnSettingsResult =
  | { status: "applied"; settings: ModelRunSettings }
  | { status: "run_finished" }
  | { status: "attempt_replaced" };

const journal = new PostgresRuntimeSessionJournal();

export async function updateTurnSettings(input: {
  sessionId: string;
  turnId: string;
  attemptEpoch: bigint;
  patch: SessionSettingsPatch;
}): Promise<UpdateTurnSettingsResult> {
  const current = await getSessionRecord(input.sessionId);
  const [attempt] = await getDb()
    .select()
    .from(sessionTurnAttempts)
    .where(
      and(
        eq(sessionTurnAttempts.sessionId, input.sessionId),
        eq(sessionTurnAttempts.turnId, input.turnId),
        eq(sessionTurnAttempts.attemptEpoch, input.attemptEpoch),
      ),
    );
  if (!attempt) {
    const [sameTurn] = await getDb()
      .select({ attemptEpoch: sessionTurnAttempts.attemptEpoch })
      .from(sessionTurnAttempts)
      .where(and(eq(sessionTurnAttempts.sessionId, input.sessionId), eq(sessionTurnAttempts.turnId, input.turnId)))
      .limit(1);
    if (!sameTurn) throw new NotFoundError("agent run not found");
    return { status: "attempt_replaced" };
  }
  if (!["preparing", "running"].includes(attempt.status)) return { status: "run_finished" };
  const [lease] = await getDb()
    .select({ attemptEpoch: sessionTurnLeases.attemptEpoch })
    .from(sessionTurnLeases)
    .where(and(eq(sessionTurnLeases.sessionId, input.sessionId), eq(sessionTurnLeases.turnId, input.turnId)));
  if (!lease || lease.attemptEpoch !== input.attemptEpoch) return { status: "attempt_replaced" };
  if ((input.patch.providerId === undefined) !== (input.patch.model === undefined)) {
    throw new ConflictError("provider and model must change together", "invalid_settings_patch");
  }
  const revision = await journal.appendSettings(input.sessionId, Number(current.currentSettingsRevision), {
    providerId: input.patch.providerId ?? current.providerId,
    model: input.patch.model ?? current.model,
    reasoningEffort: input.patch.reasoningEffort ?? current.reasoningEffort,
    authorizationMode: (input.patch.authorizationMode ?? current.authorizationMode) as AuthorizationMode,
  });
  const settings: ModelRunSettings = {
    sessionId: input.sessionId,
    turnId: input.turnId,
    attemptEpoch: input.attemptEpoch,
    revision: BigInt(revision),
    providerId: input.patch.providerId ?? current.providerId,
    model: input.patch.model ?? current.model,
    reasoningEffort: input.patch.reasoningEffort ?? (current.reasoningEffort as ReasoningEffort),
    authorizationMode: (input.patch.authorizationMode ?? current.authorizationMode) as AuthorizationMode,
  };
  const updated = await getDb()
    .update(sessionTurnAttempts)
    .set({ nextSettingsRevision: BigInt(revision) })
    .where(
      and(
        eq(sessionTurnAttempts.sessionId, input.sessionId),
        eq(sessionTurnAttempts.turnId, input.turnId),
        eq(sessionTurnAttempts.attemptEpoch, input.attemptEpoch),
        eq(sessionTurnAttempts.status, attempt.status),
      ),
    )
    .returning({ turnId: sessionTurnAttempts.turnId });
  if (updated.length !== 1) return { status: "attempt_replaced" };
  publishModelRunSettings(settings);
  return { status: "applied", settings };
}
