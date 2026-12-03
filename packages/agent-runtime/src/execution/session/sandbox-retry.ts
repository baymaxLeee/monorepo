import type { ErrorInfo, JsonValue } from "../../protocol/session-events/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import {
  permissionsForSandboxViolation,
  type AtomicSandboxRetry,
  type SandboxViolation,
} from "../atomic-tool-executor.js";

export type SandboxRetryPlan = AtomicSandboxRetry;

export interface SandboxDeniedSettlement {
  readonly outcome: "sandbox-denied" | "failed";
  readonly output: unknown;
  readonly error: ErrorInfo;
  readonly violation: JsonValue;
}

/**
 * Rebuild the one permitted escalation from durable typed denial evidence. The
 * model never supplies retry lineage or authority. A second denied Attempt is
 * terminal and therefore cannot produce another retry plan.
 */
export function sandboxRetryForCall(view: Readonly<SessionView>, callId: string): SandboxRetryPlan | undefined {
  const call = view.calls[callId];
  if (call?.capability.name !== "bash" || call.status === "settled") return undefined;
  const denial = Object.values(view.attempts)
    .filter((attempt) => attempt.callId === callId && attempt.outcome === "sandbox-denied")
    .sort((left, right) => right.ordinal - left.ordinal)[0];
  if (denial === undefined) return undefined;
  if (denial.ordinal !== 1) {
    throw new Error(`Sandbox denial for Call ${callId} exceeded the single escalation Attempt`);
  }
  const violation = sandboxViolation(denial.violation);
  if (violation === undefined) {
    throw new Error(`Sandbox denial for Call ${callId} has no typed retry evidence`);
  }
  if (violation.type === "network") {
    throw new Error(`Network sandbox denial for Call ${callId} cannot be retried without endpoint-scoped enforcement`);
  }
  return Object.freeze({
    deniedAttemptId: denial.attemptId,
    additionalPermissions: permissionsForSandboxViolation(violation),
    violation,
  });
}

/** Convert a host Bash denial into the durable Attempt outcome. Only the first
 * restricted Attempt remains retryable; a retry denial or full-access denial
 * settles the Call as failed. */
export function sandboxDeniedSettlement(
  toolName: string,
  output: unknown,
  disposition: "retry-exact-file-with-approval" | "terminal",
): SandboxDeniedSettlement | undefined {
  if (toolName !== "bash") return undefined;
  const violation = sandboxViolationFromOutput(output);
  if (violation === undefined) return undefined;
  const message =
    isRecord(output) && isRecord(output.error) && typeof output.error.message === "string"
      ? output.error.message
      : "Sandbox denied command execution";
  return {
    error: { code: "SANDBOX_DENIED", message },
    outcome:
      disposition === "retry-exact-file-with-approval" && violation.type === "file-system"
        ? "sandbox-denied"
        : "failed",
    output,
    violation,
  };
}

function sandboxViolationFromOutput(output: unknown): SandboxViolation | undefined {
  if (!isRecord(output) || !isRecord(output.error) || output.error.code !== "SANDBOX_DENIED") return undefined;
  if (!isRecord(output.data) || !isRecord(output.data.termination)) return undefined;
  const termination = output.data.termination;
  return termination.type === "sandbox-violation" ? sandboxViolation(termination.violation) : undefined;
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
