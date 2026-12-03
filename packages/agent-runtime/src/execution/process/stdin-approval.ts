import { canonicalDigest } from "../../protocol/canonical.js";
import type { ExecApprovalRequirement } from "../atomic/policy/exec-policy.js";
import { permissionProfileHasDeniedReads, type PermissionProfile } from "../atomic/policy/permissions.js";
import type { ToolPolicy } from "../atomic/policy/tool-policy.js";
import type { CommandSessions } from "./command-sessions.js";

export function terminalAuthority(commands: CommandSessions, id: number, currentProfile: PermissionProfile) {
  return { toolName: "bash" as const, retainedSessionId: id, launch: commands.launchOf(id), currentProfile };
}

export function stdinRequirement(
  terminal: ReturnType<typeof terminalAuthority>,
  stdin: string,
  policy: ToolPolicy,
): ExecApprovalRequirement {
  const allowed = { type: "skip", bypassSandbox: false, reason: null } as const;
  if (!stdin) return allowed;
  const { launch, currentProfile: current } = terminal;
  const previous = launch.permissionProfile;
  if (
    current.type === "managed" &&
    permissionProfileHasDeniedReads(current) &&
    (!launch.sandboxed ||
      previous.type !== "managed" ||
      canonicalDigest(previous.fileSystem) !== canonicalDigest(current.fileSystem))
  )
    return { type: "forbidden", reason: "terminal cannot enforce current denied-read restrictions" };
  if (
    !launch.escalated &&
    !launch.command.shell &&
    !launch.command.login &&
    launch.sandboxed === (current.type !== "disabled") &&
    canonicalDigest(previous) === canonicalDigest(current) &&
    canonicalDigest(previous) === canonicalDigest(policy.baseline)
  )
    return allowed;
  if (stdin.includes("\0")) return { type: "forbidden", reason: "terminal input contains a NUL byte" };
  return policy.prompt("terminal-input", "terminal input requires approval for its retained launch permissions");
}
