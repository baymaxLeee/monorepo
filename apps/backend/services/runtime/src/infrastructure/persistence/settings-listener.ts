import { currentModelRunSettings } from "../../application/agent/runs/physical.js";
import {
  MODEL_RUN_SETTINGS_CHANNEL,
  activeModelRunSettingsTargets,
  parseModelRunSettings,
  publishModelRunSettings,
} from "../../application/model-run-settings.js";
import { logger } from "../observability/logger.js";
import { getSql } from "./index.js";

export function listenModelRunSettings() {
  return getSql().listen(
    MODEL_RUN_SETTINGS_CHANNEL,
    (payload) => {
      try {
        publishModelRunSettings(parseModelRunSettings(payload));
      } catch (error) {
        logger.error({ err: error }, "invalid ModelRun settings notification");
      }
    },
    () => {
      for (const { sessionId, turnId, attemptEpoch } of activeModelRunSettingsTargets()) {
        void currentModelRunSettings({ sessionId, runId: turnId, attemptEpoch })
          .then(publishModelRunSettings)
          .catch((error) => logger.error({ err: error, sessionId, turnId }, "could not refresh active Turn settings"));
      }
    },
  );
}
