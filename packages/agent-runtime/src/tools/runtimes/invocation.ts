import type { FileToolAuthority, FileToolName } from "../../execution/policy/file-access.js";
import type { NetworkEndpointAuthority } from "../../execution/policy/permissions.js";
import type { ToolPolicy } from "../../execution/policy/tool-policy.js";
import { canonicalDigest, frozenSnapshot } from "../../protocol/canonical.js";
import type { ProcessIO } from "../../unified-exec/command-sessions.js";
import {
  resultFromAttempt,
  type SandboxAttempt,
  type SandboxAttemptResult,
} from "../../unified-exec/sandbox-attempt.js";
import { terminalAuthority } from "../../unified-exec/stdin-approval.js";
import { TurnServices } from "../../unified-exec/turn-services.js";
import { commandForPolicy, type BashArgs, type BashCommandArgs } from "../execution/shell-tools.js";
import { assertPermittedAction, type ExecutionPermit } from "../permit.js";

export type NetworkConnectionReview = (
  permit: ExecutionPermit,
  endpoint: NetworkEndpointAuthority,
  signal: AbortSignal,
) => Promise<boolean>;

/** Dispatches a claimed Effect to host I/O with the authority bound to its permit. */
export class ToolInvocation {
  readonly services: TurnServices;
  private closed = false;
  private draining?: Promise<void>;
  constructor(
    private readonly sharedServices: TurnServices | undefined,
    private readonly workingDirectory?: string,
    private readonly reviewNetwork?: NetworkConnectionReview,
  ) {
    this.services = sharedServices ?? new TurnServices();
  }
  assertOpen() {
    if (this.closed) throw new Error("Call executor is closed");
  }

  private permittedBashAuthority(permit: ExecutionPermit, input: BashCommandArgs) {
    const action = permit.action;
    const authority = permit.authority;
    assertPermittedAction(permit, permit.callId, { action, authority });
    if (
      !action ||
      typeof action !== "object" ||
      (action as { toolName?: unknown }).toolName !== "bash" ||
      canonicalDigest((action as { input?: unknown }).input) !== canonicalDigest(input) ||
      !authority ||
      typeof authority !== "object" ||
      (authority as { toolName?: unknown }).toolName !== "bash" ||
      !(authority as { permissionProfile?: unknown }).permissionProfile
    ) {
      throw new Error("frozen Bash authority is invalid");
    }
    return authority as ReturnType<ToolPolicy["bash"]>["authority"];
  }

  async executeTerminal(
    permit: ExecutionPermit,
    args: BashArgs,
    signal: AbortSignal | undefined,
    execute: (command: BashCommandArgs, attempt: SandboxAttempt, io: ProcessIO) => Promise<SandboxAttemptResult>,
  ) {
    this.assertOpen();
    signal?.throwIfAborted();
    const reviewNetwork: SandboxAttempt["reviewNetwork"] =
      this.reviewNetwork &&
      ((endpoint, socket) =>
        this.reviewNetwork!(permit, endpoint, signal ? AbortSignal.any([signal, socket]) : socket));
    if (args.session_id !== undefined) {
      const { currentProfile } = permit.authority as ReturnType<typeof terminalAuthority>;
      const authority = terminalAuthority(this.services.commands, args.session_id, currentProfile);
      assertPermittedAction(permit, permit.callId, { action: { toolName: "bash", input: args }, authority });
      if (permit.workspaceGeneration !== authority.launch.workspaceGeneration)
        throw new Error("terminal belongs to a different workspace generation");
      return this.services.commands.write(
        args.session_id,
        args.stdin ?? "",
        permit.callId,
        args.yield_time_ms ?? 1000,
        args.max_output_tokens ?? 10000,
        signal,
        reviewNetwork,
      );
    }
    const command = commandForPolicy(args);
    const authority = this.permittedBashAuthority(permit, command);
    return this.services.commands.start(
      {
        reviewNetwork,
        tty: command.tty ?? false,
        tokens: command.max_output_tokens ?? 10000,
        yieldMs: command.yield_time_ms ?? 10000,
        launch: {
          callId: permit.callId,
          attemptId: permit.attemptId,
          workspaceGeneration: permit.workspaceGeneration,
          command: frozenSnapshot({
            ...command,
            workdir: command.workdir ?? this.workingDirectory,
          }),
          permissionProfile: authority.permissionProfile,
          escalated: authority.permissionProfile.type === "disabled" && permit.authorizationMode !== "full-access",
        },
      },
      (io) =>
        this.services.processes.run(async (process, abortSignal) => {
          const result = await execute(
            command,
            {
              attempt: 1,
              environmentId: permit.environment.id,
              reviewNetwork:
                io.reviewNetwork &&
                ((endpoint, socket) => io.reviewNetwork!(endpoint, AbortSignal.any([abortSignal, socket]))),
              permissionProfile: authority.permissionProfile,
              process,
              abortSignal: AbortSignal.any([abortSignal, io.signal, ...(signal ? [signal] : [])]),
            },
            io,
          );
          return resultFromAttempt(result);
        }),
    );
  }

  private permittedFileAuthority(permit: ExecutionPermit, toolName: FileToolName, input: unknown) {
    const authority = permit.authority;
    assertPermittedAction(permit, permit.callId, { action: input, authority });
    if (
      !authority ||
      typeof authority !== "object" ||
      (authority as { toolName?: unknown }).toolName !== toolName ||
      !Array.isArray((authority as { accesses?: unknown }).accesses) ||
      !(authority as { permissionProfile?: unknown }).permissionProfile
    ) {
      throw new Error(`frozen ${toolName} authority is invalid`);
    }
    return authority as ReturnType<ToolPolicy["file"]>["authority"];
  }

  async runFileTool<T>(
    permit: ExecutionPermit,
    toolName: FileToolName,
    input: unknown,
    execute: (authority: FileToolAuthority) => Promise<T>,
  ): Promise<T> {
    this.assertOpen();
    const authority = this.permittedFileAuthority(permit, toolName, input);
    return this.services.processes.run((process, abortSignal) =>
      execute({
        accesses: authority.accesses,
        permissionProfile: authority.permissionProfile,
        process,
        abortSignal,
      }),
    );
  }

  close() {
    if (this.closed) return this.draining;
    this.closed = true;
    if (!this.sharedServices) {
      this.draining = this.services.close();
    }
    return this.draining;
  }
}
