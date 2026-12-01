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

const active = new Map<string, Set<SessionStepSettingsTracker>>();

class SessionStepSettingsTracker implements SessionStepSettingsReader {
  #current: SessionStepSettings;
  #closed = false;

  constructor(initial: SessionStepSettings) {
    this.#current = initial;
  }

  snapshot(): SessionStepSettings {
    return this.#current;
  }

  update(next: SessionStepSettings): void {
    if (!this.#closed && next.sessionId === this.#current.sessionId && next.revision > this.#current.revision) {
      this.#current = next;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const trackers = active.get(this.#current.sessionId);
    trackers?.delete(this);
    if (trackers?.size === 0) active.delete(this.#current.sessionId);
  }
}

export function trackSessionStepSettings(initial: SessionStepSettings): SessionStepSettingsReader & { close(): void } {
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
