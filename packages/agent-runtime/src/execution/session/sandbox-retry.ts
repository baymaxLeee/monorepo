import { canonicalDigest } from "../../protocol/canonical.js";
import type { ErrorInfo, JsonValue } from "../../protocol/session-events/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";

export type SandboxViolation =
  | { readonly type: "file-system"; readonly operation: "read" | "write"; readonly path: string }
  | { readonly type: "network"; readonly host: string; readonly port: number; readonly protocol: "http" | "https" };

export interface SandboxRetryPlan {
  readonly input: Readonly<Record<string, unknown>>;
  readonly retryId: string;
  readonly violation: SandboxViolation;
  readonly authority: Readonly<{ toolName: "bash"; input: Readonly<Record<string, unknown>> }>;
}

export interface SandboxDeniedSettlement {
  readonly outcome: "sandbox-denied";
  readonly output: unknown;
  readonly error: ErrorInfo;
  readonly violation: JsonValue;
  readonly requiredAuthorityDigest: string;
}

/**
 * Port of Codex's denial retry boundary: retry only the denied command and
 * request the smallest authority described by the typed sandbox violation.
 * The model cannot replace a network denial with unrestricted filesystem
 * access, or widen an exact path denial to a broader root.
 */
export function sandboxRetryForCall(view: Readonly<SessionView>, callId: string): SandboxRetryPlan | undefined {
  const call = view.calls[callId];
  const originalInput: unknown = call?.input;
  if (call?.capability.name !== "bash" || !isRecord(originalInput) || typeof originalInput.command !== "string") {
    return undefined;
  }
  const denial = Object.values(view.attempts)
    .filter((attempt) => attempt.callId === callId && attempt.outcome === "sandbox-denied")
    .sort((left, right) => right.ordinal - left.ordinal)[0];
  if (denial === undefined) return undefined;
  const evidence = denialEvidence(denial.output);
  if (evidence === undefined) {
    throw new Error(`Sandbox denial for Call ${callId} has no typed retry evidence`);
  }
  const additionalPermissions =
    evidence.violation.type === "network"
      ? { network: { enabled: true as const } }
      : {
          file_system:
            evidence.violation.operation === "read"
              ? { read: [evidence.violation.path] }
              : { write: [evidence.violation.path] },
        };
  const input = Object.freeze({
    ...originalInput,
    additional_permissions: additionalPermissions,
    justification: denialReason(evidence.violation),
    retry_of: evidence.retryId,
    sandbox_permissions: "with_additional_permissions" as const,
  });
  return {
    authority: Object.freeze({ toolName: "bash", input }),
    input,
    retryId: evidence.retryId,
    violation: evidence.violation,
  };
}

/** Convert a model-visible Bash denial into the durable Attempt outcome used by
 * SessionKernel. Returns undefined for ordinary semantic tool failures. */
export function sandboxDeniedSettlement(
  toolName: string,
  originalInput: unknown,
  output: unknown,
): SandboxDeniedSettlement | undefined {
  if (toolName !== "bash") return undefined;
  const evidence = denialEvidence(output);
  if (evidence === undefined) return undefined;
  const base = isRecord(originalInput) ? originalInput : {};
  const additionalPermissions =
    evidence.violation.type === "network"
      ? { network: { enabled: true as const } }
      : {
          file_system:
            evidence.violation.operation === "read"
              ? { read: [evidence.violation.path] }
              : { write: [evidence.violation.path] },
        };
  const retryInput = {
    ...base,
    additional_permissions: additionalPermissions,
    justification: denialReason(evidence.violation),
    retry_of: evidence.retryId,
    sandbox_permissions: "with_additional_permissions",
  };
  const message =
    isRecord(output) && isRecord(output.error) && typeof output.error.message === "string"
      ? output.error.message
      : "Sandbox denied command execution";
  return {
    error: { code: "SANDBOX_DENIED", message },
    outcome: "sandbox-denied",
    output,
    requiredAuthorityDigest: canonicalDigest({ toolName: "bash", input: retryInput }),
    violation: evidence.violation,
  };
}

function denialReason(violation: SandboxViolation): string {
  return violation.type === "network"
    ? `Retry requires network access to ${violation.host}:${violation.port}.`
    : `Retry requires ${violation.operation} access to ${violation.path}.`;
}

function denialEvidence(
  output: unknown,
): { readonly retryId: string; readonly violation: SandboxViolation } | undefined {
  if (!isRecord(output) || !isRecord(output.error) || output.error.code !== "SANDBOX_DENIED") return undefined;
  if (!isRecord(output.data) || !isRecord(output.data.termination)) return undefined;
  const termination = output.data.termination;
  if (termination.type !== "sandbox-violation" || typeof termination.retryId !== "string") return undefined;
  const violation = sandboxViolation(termination.violation);
  return violation === undefined ? undefined : { retryId: termination.retryId, violation };
}

function sandboxViolation(value: unknown): SandboxViolation | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "network" &&
    typeof value.host === "string" &&
    typeof value.port === "number" &&
    (value.protocol === "http" || value.protocol === "https")
  ) {
    return { type: "network", host: value.host, port: value.port, protocol: value.protocol };
  }
  if (
    value.type === "file-system" &&
    (value.operation === "read" || value.operation === "write") &&
    typeof value.path === "string"
  ) {
    return { type: "file-system", operation: value.operation, path: value.path };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
