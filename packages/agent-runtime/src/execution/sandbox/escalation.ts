import type { ErrorInfo, JsonValue } from "../../protocol/session-events/index.js";

export type SandboxViolation =
  | { type: "file-system"; operation: "read" | "write"; path: string }
  | {
      type: "network";
      environmentId: string;
      host: string;
      port: number;
      protocol: "http" | "https";
    };

export interface SandboxDeniedSettlement {
  readonly outcome: "failed";
  readonly output: unknown;
  readonly error: ErrorInfo;
  readonly violation: JsonValue;
}

/** A runtime sandbox denial may follow earlier side effects in the same command.
 * Additional authority can make a future Call valid; it can never prove that
 * replaying this Call is safe. The denied Attempt is therefore terminal. */
export function sandboxDeniedSettlement(toolName: string, output: unknown): SandboxDeniedSettlement | undefined {
  if (toolName !== "bash") return undefined;
  const violation = sandboxViolationFromOutput(output);
  if (violation === undefined) return undefined;
  const message =
    isRecord(output) && isRecord(output.error) && typeof output.error.message === "string"
      ? output.error.message
      : "Sandbox denied command execution";
  return {
    error: { code: "SANDBOX_DENIED", message },
    outcome: "failed",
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
    typeof value.environmentId === "string" &&
    typeof value.host === "string" &&
    typeof value.port === "number" &&
    (value.protocol === "http" || value.protocol === "https")
  ) {
    return {
      type: "network",
      environmentId: value.environmentId,
      host: value.host,
      port: value.port,
      protocol: value.protocol,
    };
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
