import type { AuthorizationMode } from "@repo/agent-runtime";

import type { ReasoningEffort } from "#runtime/provider-model";

export const MODEL_RUN_SETTINGS_CHANNEL = "runtime_model_run_settings";

export interface ModelRunSettings {
  sessionId: string;
  turnId: string;
  attemptEpoch: bigint;
  revision: bigint;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  authorizationMode: AuthorizationMode;
}

export interface ModelRunSettingsReader {
  snapshot(): ModelRunSettings;
}

export interface ModelRunSettingsSubscription extends ModelRunSettingsReader {
  subscribe(listener: (settings: ModelRunSettings) => void): () => void;
  close(): void;
}

function targetKey(settings: Pick<ModelRunSettings, "turnId" | "attemptEpoch">): string {
  return `${settings.turnId}:${settings.attemptEpoch.toString()}`;
}

const active = new Map<string, Set<ModelRunSettingsTracker>>();

class ModelRunSettingsTracker implements ModelRunSettingsSubscription {
  #current: ModelRunSettings;
  #closed = false;
  #listeners = new Set<(settings: ModelRunSettings) => void>();

  constructor(initial: ModelRunSettings) {
    this.#current = initial;
  }

  snapshot(): ModelRunSettings {
    return this.#current;
  }

  subscribe(listener: (settings: ModelRunSettings) => void): () => void {
    if (this.#closed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  update(next: ModelRunSettings): void {
    if (
      this.#closed ||
      next.sessionId !== this.#current.sessionId ||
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

export function trackModelRunSettings(initial: ModelRunSettings): ModelRunSettingsSubscription {
  const tracker = new ModelRunSettingsTracker(initial);
  const key = targetKey(initial);
  const trackers = active.get(key) ?? new Set<ModelRunSettingsTracker>();
  trackers.add(tracker);
  active.set(key, trackers);
  return tracker;
}

export function publishModelRunSettings(next: ModelRunSettings): void {
  for (const tracker of active.get(targetKey(next)) ?? []) tracker.update(next);
}

export function activeModelRunSettingsTargets(): ModelRunSettings[] {
  return [...active.values()].flatMap((trackers) => [...trackers].map((tracker) => tracker.snapshot()));
}

export function serializeModelRunSettings(settings: ModelRunSettings): string {
  return JSON.stringify({
    ...settings,
    attemptEpoch: settings.attemptEpoch.toString(),
    revision: settings.revision.toString(),
  });
}

export function parseModelRunSettings(payload: string): ModelRunSettings {
  const value = JSON.parse(payload) as Record<string, unknown>;
  if (
    typeof value.sessionId !== "string" ||
    typeof value.turnId !== "string" ||
    typeof value.attemptEpoch !== "string" ||
    typeof value.revision !== "string" ||
    typeof value.providerId !== "string" ||
    typeof value.model !== "string" ||
    !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value.reasoningEffort)) ||
    !["ask-for-approval", "risk-based-approval", "full-access"].includes(String(value.authorizationMode))
  ) {
    throw new Error("ModelRun settings notification is invalid");
  }
  return {
    sessionId: value.sessionId,
    turnId: value.turnId,
    attemptEpoch: BigInt(value.attemptEpoch),
    revision: BigInt(value.revision),
    providerId: value.providerId,
    model: value.model,
    reasoningEffort: value.reasoningEffort as ReasoningEffort,
    authorizationMode: value.authorizationMode as AuthorizationMode,
  };
}
