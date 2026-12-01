import type { ApprovalPolicy, BuiltInPermissionProfileId } from "@repo/agent-runtime";

import type { ReasoningEffort } from "#runtime/provider-model";

export const SESSION_STEP_SETTINGS_CHANNEL = "runtime_session_step_settings";

export interface SessionStepSettings {
  sessionId: string;
  revision: bigint;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  approvalPolicy: ApprovalPolicy;
  permissionProfile: BuiltInPermissionProfileId;
}

export interface SessionStepSettingsReader {
  snapshot(): SessionStepSettings;
}

export interface SessionStepSettingsSubscription extends SessionStepSettingsReader {
  subscribe(listener: (settings: SessionStepSettings) => void): () => void;
  close(): void;
}

const active = new Map<string, Set<SessionStepSettingsTracker>>();

class SessionStepSettingsTracker implements SessionStepSettingsSubscription {
  #current: SessionStepSettings;
  #closed = false;
  #listeners = new Set<(settings: SessionStepSettings) => void>();

  constructor(initial: SessionStepSettings) {
    this.#current = initial;
  }

  snapshot(): SessionStepSettings {
    return this.#current;
  }

  subscribe(listener: (settings: SessionStepSettings) => void): () => void {
    if (this.#closed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  update(next: SessionStepSettings): void {
    if (this.#closed || next.sessionId !== this.#current.sessionId || next.revision <= this.#current.revision) return;
    const previous = this.#current;
    this.#current = next;
    if (
      previous.providerId === next.providerId &&
      previous.model === next.model &&
      previous.reasoningEffort === next.reasoningEffort &&
      previous.approvalPolicy === next.approvalPolicy &&
      previous.permissionProfile === next.permissionProfile
    )
      return;
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // A best-effort UI notification cannot roll back or make a committed
        // settings update look failed to its caller. The next detail read remains authoritative.
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    const trackers = active.get(this.#current.sessionId);
    trackers?.delete(this);
    if (trackers?.size === 0) active.delete(this.#current.sessionId);
  }
}

export function trackSessionStepSettings(initial: SessionStepSettings): SessionStepSettingsSubscription {
  const tracker = new SessionStepSettingsTracker(initial);
  const trackers = active.get(initial.sessionId) ?? new Set<SessionStepSettingsTracker>();
  trackers.add(tracker);
  active.set(initial.sessionId, trackers);
  return tracker;
}

export function publishSessionStepSettings(next: SessionStepSettings): void {
  for (const tracker of active.get(next.sessionId) ?? []) tracker.update(next);
}

export function activeSessionStepSettingsIds(): string[] {
  return [...active.keys()];
}

export function serializeSessionStepSettings(settings: SessionStepSettings): string {
  return JSON.stringify({ ...settings, revision: settings.revision.toString() });
}

export function parseSessionStepSettings(payload: string): SessionStepSettings {
  const value = JSON.parse(payload) as Record<string, unknown>;
  if (
    typeof value.sessionId !== "string" ||
    typeof value.revision !== "string" ||
    typeof value.providerId !== "string" ||
    typeof value.model !== "string" ||
    !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value.reasoningEffort)) ||
    !["never", "on-request", "unless-trusted", "granular"].includes(String(value.approvalPolicy)) ||
    ![":read-only", ":workspace", ":danger-full-access"].includes(String(value.permissionProfile))
  ) {
    throw new Error("session step settings notification is invalid");
  }
  return {
    sessionId: value.sessionId,
    revision: BigInt(value.revision),
    providerId: value.providerId,
    model: value.model,
    reasoningEffort: value.reasoningEffort as ReasoningEffort,
    approvalPolicy: value.approvalPolicy as ApprovalPolicy,
    permissionProfile: value.permissionProfile as BuiltInPermissionProfileId,
  };
}
