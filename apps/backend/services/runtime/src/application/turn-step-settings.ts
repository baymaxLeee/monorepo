import type { AuthorizationMode } from "@repo/agent-runtime";

import type { ReasoningEffort } from "#runtime/provider-model";

export const TURN_STEP_SETTINGS_CHANNEL = "runtime_turn_step_settings";

export interface TurnStepSettings {
  threadId: string;
  turnId: string;
  attemptEpoch: bigint;
  revision: bigint;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  authorizationMode: AuthorizationMode;
}

export interface TurnStepSettingsReader {
  snapshot(): TurnStepSettings;
}

export interface TurnStepSettingsSubscription extends TurnStepSettingsReader {
  subscribe(listener: (settings: TurnStepSettings) => void): () => void;
  close(): void;
}

function targetKey(settings: Pick<TurnStepSettings, "turnId" | "attemptEpoch">): string {
  return `${settings.turnId}:${settings.attemptEpoch.toString()}`;
}

const active = new Map<string, Set<TurnStepSettingsTracker>>();

class TurnStepSettingsTracker implements TurnStepSettingsSubscription {
  #current: TurnStepSettings;
  #closed = false;
  #listeners = new Set<(settings: TurnStepSettings) => void>();

  constructor(initial: TurnStepSettings) {
    this.#current = initial;
  }

  snapshot(): TurnStepSettings {
    return this.#current;
  }

  subscribe(listener: (settings: TurnStepSettings) => void): () => void {
    if (this.#closed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  update(next: TurnStepSettings): void {
    if (
      this.#closed ||
      next.threadId !== this.#current.threadId ||
      next.turnId !== this.#current.turnId ||
      next.attemptEpoch !== this.#current.attemptEpoch ||
      next.revision <= this.#current.revision
    )
      return;
    const previous = this.#current;
    this.#current = next;
    if (
      previous.providerId === next.providerId &&
      previous.model === next.model &&
      previous.reasoningEffort === next.reasoningEffort &&
      previous.authorizationMode === next.authorizationMode
    )
      return;
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // A best-effort stream notification cannot make the committed update
        // fail. The next model step still reads this exact task snapshot.
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    const key = targetKey(this.#current);
    const trackers = active.get(key);
    trackers?.delete(this);
    if (trackers?.size === 0) active.delete(key);
  }
}

export function trackTurnStepSettings(initial: TurnStepSettings): TurnStepSettingsSubscription {
  const tracker = new TurnStepSettingsTracker(initial);
  const key = targetKey(initial);
  const trackers = active.get(key) ?? new Set<TurnStepSettingsTracker>();
  trackers.add(tracker);
  active.set(key, trackers);
  return tracker;
}

export function publishTurnStepSettings(next: TurnStepSettings): void {
  for (const tracker of active.get(targetKey(next)) ?? []) tracker.update(next);
}

export function activeTurnStepSettingsTargets(): string[] {
  return [...active.keys()];
}

export function serializeTurnStepSettings(settings: TurnStepSettings): string {
  return JSON.stringify({
    ...settings,
    attemptEpoch: settings.attemptEpoch.toString(),
    revision: settings.revision.toString(),
  });
}

export function parseTurnStepSettings(payload: string): TurnStepSettings {
  const value = JSON.parse(payload) as Record<string, unknown>;
  if (
    typeof value.threadId !== "string" ||
    typeof value.turnId !== "string" ||
    typeof value.attemptEpoch !== "string" ||
    typeof value.revision !== "string" ||
    typeof value.providerId !== "string" ||
    typeof value.model !== "string" ||
    !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value.reasoningEffort)) ||
    !["ask-for-approval", "risk-based-approval", "full-access"].includes(String(value.authorizationMode))
  ) {
    throw new Error("turn step settings notification is invalid");
  }
  return {
    threadId: value.threadId,
    turnId: value.turnId,
    attemptEpoch: BigInt(value.attemptEpoch),
    revision: BigInt(value.revision),
    providerId: value.providerId,
    model: value.model,
    reasoningEffort: value.reasoningEffort as ReasoningEffort,
    authorizationMode: value.authorizationMode as AuthorizationMode,
  };
}
