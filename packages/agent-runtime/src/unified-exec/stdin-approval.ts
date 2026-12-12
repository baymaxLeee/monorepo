import type { ExecApprovalRequirement } from "../exec-policy.js";
import { permissionProfileHasDeniedReads, type PermissionProfile } from "../execution/policy/permissions.js";
import type { ToolPolicy } from "../execution/policy/tool-policy.js";
import { canonicalDigest } from "../protocol/canonical.js";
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
    (previous.type !== "managed" || canonicalDigest(previous.fileSystem) !== canonicalDigest(current.fileSystem))
  )
    return { type: "forbidden", reason: "terminal cannot enforce current denied-read restrictions" };
  if (
    !launch.escalated &&
    canonicalDigest(previous) === canonicalDigest(current) &&
    canonicalDigest(previous) === canonicalDigest(policy.baseline)
  )
    return allowed;
  const reason = "terminal input requires approval for its retained launch permissions";
  const requirement = policy.prompt(reason);
  if (requirement.type === "skip") return requirement;
  if (stdin.includes("\0")) return { type: "forbidden", reason: "terminal input contains a NUL byte" };
  const reviewDetails = {
    input: stdin,
    session_id: terminal.retainedSessionId,
    cwd: launch.command.workdir,
    launchProfile: previous,
    currentProfile: current,
  };
  // The size limit applies to escaped input, retained authority
  // and the reason. The original launch command has its own context budget.
  if (Buffer.byteLength(JSON.stringify(reviewDetails, null, 2)) + Buffer.byteLength(reason) > 8_000)
    return { type: "forbidden", reason: "terminal input and permission details are too large to review safely" };
  return requirement;
}
