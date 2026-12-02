import { and, eq, sql } from "drizzle-orm";

import { getDb } from "../infrastructure/persistence/index.js";
import { threadTurns, threads, turnAttempts, turnLeases } from "../infrastructure/persistence/schema.js";
import {
  updateAttemptNextStepSettings,
  type ThreadSettingsPatch,
} from "../infrastructure/persistence/thread-settings.js";
import {
  publishTurnStepSettings,
  serializeTurnStepSettings,
  TURN_STEP_SETTINGS_CHANNEL,
  type TurnStepSettings,
} from "./turn-step-settings.js";

export type TurnSettingsUpdateResult =
  | { status: "applied"; settings: TurnStepSettings; changed: boolean }
  | { status: "target-unavailable" };

/** Apply a sparse update only to later steps of one exact live attempt.
 * The Thread's future-Turn pointer is deliberately untouched. */
export async function updateTurnSettings(input: {
  threadId: string;
  turnId: string;
  attemptEpoch: bigint;
  patch: ThreadSettingsPatch;
}): Promise<TurnSettingsUpdateResult> {
  const result = await getDb().transaction(async (tx) => {
    const [thread] = await tx.select().from(threads).where(eq(threads.id, input.threadId)).for("update");
    if (!thread) return { status: "target-unavailable" } as const;
    const [turn] = await tx
      .select()
      .from(threadTurns)
      .where(and(eq(threadTurns.id, input.turnId), eq(threadTurns.threadId, input.threadId)))
      .for("update");
    if (!turn || !["running", "waiting"].includes(turn.status)) return { status: "target-unavailable" } as const;
    const [attempt] = await tx
      .select()
      .from(turnAttempts)
      .where(
        and(
          eq(turnAttempts.turnId, input.turnId),
          eq(turnAttempts.attemptEpoch, input.attemptEpoch),
          eq(turnAttempts.threadId, input.threadId),
        ),
      )
      .for("update");
    if (!attempt || attempt.status !== turn.status) return { status: "target-unavailable" } as const;
    const now = new Date();
    if (turn.status === "running") {
      const [lease] = await tx
        .select()
        .from(turnLeases)
        .where(
          and(
            eq(turnLeases.threadId, input.threadId),
            eq(turnLeases.turnId, input.turnId),
            eq(turnLeases.attemptEpoch, input.attemptEpoch),
          ),
        )
        .for("update");
      if (!lease || lease.expiresAt <= now) return { status: "target-unavailable" } as const;
    } else {
      const [lease] = await tx.select().from(turnLeases).where(eq(turnLeases.turnId, input.turnId)).for("update");
      if (lease) return { status: "target-unavailable" } as const;
    }
    const updated = await updateAttemptNextStepSettings(tx, attempt, input.patch, now);
    const settings: TurnStepSettings = {
      threadId: input.threadId,
      turnId: input.turnId,
      attemptEpoch: input.attemptEpoch,
      ...updated.settings,
    };
    if (updated.changed) {
      await tx.execute(sql`SELECT pg_notify(${TURN_STEP_SETTINGS_CHANNEL}, ${serializeTurnStepSettings(settings)})`);
    }
    return { status: "applied", settings, changed: updated.changed } as const;
  });
  if (result.status === "applied" && result.changed) publishTurnStepSettings(result.settings);
  return result;
}
