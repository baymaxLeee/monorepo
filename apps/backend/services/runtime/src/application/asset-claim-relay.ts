export interface ClaimIntent {
  owner_type: string;
  owner_id: string;
  slot: string;
  asset_id: string;
  revision_id: string | null;
  kind: "strong" | "snapshot" | "lease" | "weak";
  generation: number;
  desired_state: "active" | "released";
  attempt_count: number;
  state_version: string;
}

interface Identity {
  ownerType: string;
  ownerId: string;
  slot: string;
  generation: number;
}
export interface ClaimDelivery {
  claimNext(): Promise<ClaimIntent | undefined>;
  prepareClaim(input: Identity & { assetId: string; revisionId: string; kind: ClaimIntent["kind"] }): Promise<unknown>;
  activateClaim(input: Identity): Promise<unknown>;
  releaseClaim(input: Identity): Promise<unknown>;
  markDelivered(intent: ClaimIntent): Promise<void>;
  markFailed(intent: ClaimIntent, attempt: number, nextAttempt: string, message: string): Promise<void>;
  reportError(error: unknown, intent: ClaimIntent): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

async function deliver(intent: ClaimIntent, deps: ClaimDelivery): Promise<void> {
  const identity = {
    ownerType: intent.owner_type,
    ownerId: intent.owner_id,
    slot: intent.slot,
    generation: intent.generation,
  };
  try {
    if (!intent.revision_id) throw new Error("session file claim has no revision");
    await deps.prepareClaim({
      ...identity,
      assetId: intent.asset_id,
      revisionId: intent.revision_id,
      kind: intent.kind,
    });
    if (intent.desired_state === "released") {
      await deps.releaseClaim(identity);
    } else {
      await deps.activateClaim(identity);
    }
    await deps.markDelivered(intent);
  } catch (error) {
    const attempt = intent.attempt_count + 1;
    const nextAttempt = new Date(Date.now() + Math.min(300, 2 ** Math.min(attempt, 8)) * 1000).toISOString();
    await deps.markFailed(intent, attempt, nextAttempt, errorMessage(error).slice(0, 2000));
    deps.reportError(error, intent);
  }
}

export async function drainAssetClaimIntents(deps: ClaimDelivery, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const intent = await deps.claimNext();
    if (!intent) return;
    await deliver(intent, deps);
  }
}
