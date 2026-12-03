import {
  reconcileOrphanedRuns,
  reconcileDelegatedTasks,
  reconcileSandboxExecutions,
  resumeClaimedAgentRun,
  startOrphanRunReconciler,
  startDelegationReconciler,
  startSandboxExecutionReconciler,
} from "../application/agent/index.js";
import type { ToolCatalog } from "../application/agent/tools/catalog.js";
import { startAssetClaimRelay } from "../application/asset-claim-relay.js";
import { markBootFailed, markBootReady } from "../infrastructure/health/readiness.js";
import { logger } from "../infrastructure/observability/logger.js";
import { getSql } from "../infrastructure/persistence/index.js";

export async function bootstrapServer(toolCatalog: ToolCatalog): Promise<void> {
  try {
    await getSql()`SELECT 1`;
    const recoverClaimed = (recovery: Parameters<typeof resumeClaimedAgentRun>[0]) =>
      resumeClaimedAgentRun(recovery, toolCatalog);
    await reconcileOrphanedRuns(recoverClaimed);
    await reconcileDelegatedTasks(toolCatalog);
    await reconcileSandboxExecutions();
    startOrphanRunReconciler(recoverClaimed);
    startDelegationReconciler(toolCatalog);
    startSandboxExecutionReconciler();
    startAssetClaimRelay();
    markBootReady();
    logger.info("runtime server bootstrap complete");
  } catch (error) {
    markBootFailed(error);
    logger.error({ err: error }, "runtime server bootstrap failed");
    throw error;
  }
}
