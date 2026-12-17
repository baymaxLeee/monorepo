import type { ClaimIntent } from "../../application/asset-claim-relay.js";
import { getSql } from "./index.js";

interface ClaimIntentRow extends Omit<ClaimIntent, "generation"> {
  generation: string;
}

export async function claimNext(): Promise<ClaimIntent | undefined> {
  const [row] = await getSql()<ClaimIntentRow[]>`
    WITH candidate AS (
      SELECT owner_type, owner_id, slot
      FROM asset_claim_intents
      WHERE delivered_at IS NULL
        AND next_attempt_at <= NOW()
        AND (lease_until IS NULL OR lease_until <= NOW())
      ORDER BY next_attempt_at, updated_at
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE asset_claim_intents AS intent
    SET lease_until = NOW() + INTERVAL '1 minute'
    FROM candidate
    WHERE intent.owner_type = candidate.owner_type
      AND intent.owner_id = candidate.owner_id
      AND intent.slot = candidate.slot
    RETURNING intent.owner_type, intent.owner_id, intent.slot,
      intent.asset_id, intent.revision_id, intent.kind, intent.generation, intent.desired_state,
      intent.attempt_count, intent.state_version
  `;
  if (!row) return undefined;
  const generation = Number(row.generation);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error(`invalid asset claim generation ${JSON.stringify(row.generation)}`);
  }
  return { ...row, generation };
}

export async function markDelivered(intent: ClaimIntent): Promise<void> {
  await getSql()`
      UPDATE asset_claim_intents
      SET delivered_at = NOW(), lease_until = NULL, last_error = NULL, updated_at = NOW()
      WHERE owner_type = ${intent.owner_type}
        AND owner_id = ${intent.owner_id}
        AND slot = ${intent.slot}
        AND generation = ${intent.generation}
        AND state_version = ${intent.state_version}
        AND desired_state = ${intent.desired_state}
    `;
}

export async function markFailed(
  intent: ClaimIntent,
  attempt: number,
  nextAttempt: string,
  message: string,
): Promise<void> {
  await getSql()`
      UPDATE asset_claim_intents
      SET attempt_count = ${attempt}, next_attempt_at = ${nextAttempt}, lease_until = NULL,
          last_error = ${message}, updated_at = NOW()
      WHERE owner_type = ${intent.owner_type}
        AND owner_id = ${intent.owner_id}
        AND slot = ${intent.slot}
        AND generation = ${intent.generation}
        AND state_version = ${intent.state_version}
        AND desired_state = ${intent.desired_state}
    `;
}
