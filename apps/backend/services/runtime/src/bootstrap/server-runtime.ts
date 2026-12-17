import { periodic, type Stop } from "@backend/platform-node/lifecycle";

import type { TurnHost } from "../application/agent/runs/turn-host.js";
import { drainAssetClaimIntents, type ClaimDelivery } from "../application/asset-claim-relay.js";
import { storageClient } from "../infrastructure/clients/storage.js";
import { reconcileSandboxExecutions } from "../infrastructure/host/runs/sandbox-executions.js";
import { logger } from "../infrastructure/observability/logger.js";
import { claimNext, markDelivered, markFailed } from "../infrastructure/persistence/claim-intents.js";
import { getSql } from "../infrastructure/persistence/index.js";
import { runs } from "./runs.js";

const claims: ClaimDelivery = {
  claimNext,
  markDelivered,
  markFailed,
  prepareClaim: (input) => storageClient().prepareClaim(input),
  activateClaim: (input) => storageClient().activateClaim(input),
  releaseClaim: (input) => storageClient().releaseClaim(input),
  reportError: (err, intent) =>
    logger.warn({ err, ownerType: intent.owner_type, ownerId: intent.owner_id }, "asset claim delivery failed"),
};

export async function startRecoveries(turnHost: TurnHost, signal: AbortSignal): Promise<Stop[]> {
  await getSql()`SELECT 1`;
  if (signal.aborted) return [];
  await reconcileSandboxExecutions();
  if (signal.aborted) return [];
  await runs.wakePendingSessions(turnHost);
  if (signal.aborted) return [];
  return [
    periodic(
      30_000,
      () => reconcileSandboxExecutions(),
      (err) => logger.error({ err }, "sandbox reconciliation failed"),
    ),
    periodic(
      5_000,
      (stop) => drainAssetClaimIntents(claims, stop),
      (err) => logger.error({ err }, "asset claim drain failed"),
      true,
    ),
    periodic(
      1_000,
      () => runs.wakePendingSessions(turnHost),
      (err) => logger.error({ err }, "delegation reconciliation failed"),
    ),
  ];
}
