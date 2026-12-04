import type { NetworkEndpointAuthority, PermissionProfile } from "../policy/permissions.js";
import type { SandboxViolation } from "../sandbox/escalation.js";
import type { ProcessIdentity } from "./process-manager.js";

export interface CommandOutputStreamMetadata {
  totalBytes: number;
  truncated: boolean;
}

export interface CommandOutputMetadata {
  stdout: CommandOutputStreamMetadata;
  stderr: CommandOutputStreamMetadata;
}

interface SandboxAttemptOutput {
  stdout: string;
  stderr: string;
  outputMetadata?: CommandOutputMetadata;
}

export type SandboxAttemptResult = SandboxAttemptOutput & CommandTermination;

export interface SandboxAttempt {
  attempt: 1 | 2;
  environmentId: string;
  reviewNetwork?: (endpoint: NetworkEndpointAuthority, signal: AbortSignal) => Promise<boolean>;
  sandboxed: boolean;
  permissionProfile: PermissionProfile;
  process: ProcessIdentity;
  abortSignal: AbortSignal;
}

export type CommandTermination =
  | { type: "exit"; exitCode: number }
  | { type: "timeout"; timeoutMs: number }
  | { type: "start-error"; message: string }
  | { type: "sandbox-unavailable"; message: string }
  | { type: "sandbox-violation"; violation: SandboxViolation };

export interface CodexCommandResult {
  stdout: string;
  stderr: string;
  outputMetadata?: CommandOutputMetadata;
  termination: CommandTermination;
}

export function resultFromAttempt(result: SandboxAttemptResult): CodexCommandResult {
  const output = {
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.outputMetadata ? { outputMetadata: result.outputMetadata } : {}),
  };
  switch (result.type) {
    case "exit":
      return { ...output, termination: { type: "exit", exitCode: result.exitCode } };
    case "timeout":
      return { ...output, termination: { type: "timeout", timeoutMs: result.timeoutMs } };
    case "start-error":
      return { ...output, termination: { type: "start-error", message: result.message } };
    case "sandbox-unavailable":
      return { ...output, termination: { type: "sandbox-unavailable", message: result.message } };
    case "sandbox-violation":
      return { ...output, termination: { type: "sandbox-violation", violation: result.violation } };
  }
}
