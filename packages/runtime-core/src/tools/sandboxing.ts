import type { ExecApprovalRequirement } from "../exec-policy.js";
import {
  permissionProfileForApprovedCommand,
  permissionProfileHasDeniedReads,
  type PermissionProfile,
} from "../execution/policy/permissions.js";

/** Freeze the profile the host may launch after the requirement is satisfied.
 * A prefix match alone can
 * never widen writes when mandatory denied reads require managed enforcement. */
export function firstAttemptPermissionProfile(
  profile: PermissionProfile,
  requirement: Exclude<ExecApprovalRequirement, { type: "forbidden" }>,
  requested: "use_default" | "require_escalated" | undefined,
  immutableWriteRoots?: readonly string[],
): PermissionProfile {
  const escalated = requested === "require_escalated";
  const trusted = requirement.type === "skip" && requirement.bypassSandbox;
  if ((!escalated && !trusted) || profile.type === "disabled") return profile;
  if (profile.type === "external") {
    throw new Error("The executor cannot run outside the command sandbox while preserving mandatory restrictions");
  }
  if (!permissionProfileHasDeniedReads(profile)) return { type: "disabled" };
  if (escalated && requirement.type !== "skip")
    return permissionProfileForApprovedCommand(profile, immutableWriteRoots);
  return profile;
}
