import { and, eq } from "drizzle-orm";

import {
  activeTurnStepSettingsTargets,
  parseTurnStepSettings,
  publishTurnStepSettings,
  TURN_STEP_SETTINGS_CHANNEL,
  type TurnStepSettings,
} from "../../application/turn-step-settings.js";
import { logger } from "../observability/logger.js";
import { getDb, getSql } from "./index.js";
import { threadSettings, turnAttempts } from "./schema.js";

async function readTarget(target: string): Promise<TurnStepSettings | null> {
  const separator = target.lastIndexOf(":");
  if (separator < 1) return null;
  const turnId = target.slice(0, separator);
  const attemptEpoch = BigInt(target.slice(separator + 1));
  const [row] = await getDb()
    .select({ attempt: turnAttempts, settings: threadSettings })
    .from(turnAttempts)
    .innerJoin(
      threadSettings,
      and(
        eq(threadSettings.threadId, turnAttempts.threadId),
        eq(threadSettings.revision, turnAttempts.nextSettingsRevision),
      ),
    )
    .where(and(eq(turnAttempts.turnId, turnId), eq(turnAttempts.attemptEpoch, attemptEpoch)));
  if (!row) return null;
  return {
    threadId: row.attempt.threadId,
    turnId,
    attemptEpoch,
    revision: row.settings.revision,
    providerId: row.settings.providerId,
    model: row.settings.model,
    reasoningEffort: row.settings.reasoningEffort as TurnStepSettings["reasoningEffort"],
    authorizationMode: row.settings.authorizationMode as TurnStepSettings["authorizationMode"],
  };
}

async function reconcileActiveSettings(): Promise<void> {
  const settings = await Promise.all(activeTurnStepSettingsTargets().map(readTarget));
  for (const snapshot of settings) if (snapshot) publishTurnStepSettings(snapshot);
}

export async function startTurnStepSettingsListener(): Promise<{ unlisten(): Promise<void> }> {
  return getSql().listen(
    TURN_STEP_SETTINGS_CHANNEL,
    (payload) => {
      try {
        publishTurnStepSettings(parseTurnStepSettings(payload));
      } catch (error) {
        logger.error({ err: error }, "invalid turn step settings notification");
      }
    },
    () => {
      void reconcileActiveSettings().catch((error) =>
        logger.error({ err: error }, "failed to reconcile active turn step settings"),
      );
    },
  );
}
