import {
  activeSessionStepSettingsIds,
  parseSessionStepSettings,
  publishSessionStepSettings,
  SESSION_STEP_SETTINGS_CHANNEL,
} from "../../application/session-step-settings.js";
import { getSessionStepSettings } from "../../application/sessions.js";
import { logger } from "../observability/logger.js";
import { getSql } from "./index.js";

async function reconcileActiveSettings(): Promise<void> {
  const settings = await Promise.all(
    activeSessionStepSettingsIds().map((sessionId) => getSessionStepSettings(sessionId)),
  );
  for (const snapshot of settings) publishSessionStepSettings(snapshot);
}

export async function startSessionStepSettingsListener(): Promise<{ unlisten(): Promise<void> }> {
  return getSql().listen(
    SESSION_STEP_SETTINGS_CHANNEL,
    (payload) => {
      try {
        publishSessionStepSettings(parseSessionStepSettings(payload));
      } catch (error) {
        logger.error({ err: error }, "invalid session step settings notification");
      }
    },
    () => {
      void reconcileActiveSettings().catch((error) =>
        logger.error({ err: error }, "failed to reconcile active session step settings"),
      );
    },
  );
}
