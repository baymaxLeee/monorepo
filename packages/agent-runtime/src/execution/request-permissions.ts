import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../tools/core/manifest.js";
import type { ToolOrchestrator } from "./orchestrator.js";
import type { AdditionalPermissionProfile } from "./permissions.js";

const paths = z.array(z.string().min(1)).min(1).max(32);
const networkPermission = z.strictObject({ enabled: z.literal(true) });

export const requestPermissionsArgs = z
  .strictObject({
    file_system: z.strictObject({ read: paths.optional(), write: paths.optional() }).optional(),
    network: networkPermission.optional(),
    justification: z.string().trim().min(1).max(2000),
    scope: z.literal("turn").default("turn"),
  })
  .refine((input) => Boolean(input.file_system || input.network), {
    message: "request at least one file or network permission",
  });

export type RequestPermissionsInput = z.infer<typeof requestPermissionsArgs>;

export function permissionsFromRequest(input: RequestPermissionsInput): AdditionalPermissionProfile {
  return {
    ...(input.file_system ? { file_system: input.file_system } : {}),
    ...(input.network ? { network: input.network } : {}),
  };
}

export function createRequestPermissionsTool(orchestrator: ToolOrchestrator) {
  const network = orchestrator.networkPermissionRequests;
  const supportsNetwork = network !== "unsupported";
  const networkDescription =
    network === "enabled" ? " and turn on HTTP(S) network access while retaining filesystem isolation" : "";
  return defineAgentTool(
    "request_permissions",
    tool({
      description: `Request additional file authority${networkDescription} for the current logical turn. Grants never persist to another turn. Use absolute file paths.`,
      inputSchema: requestPermissionsArgs,
      execute: (input, options) => orchestrator.grantPermissions(options.toolCallId, input),
    }),
    {
      capability: "files",
      effect: "none",
      trust: "private-untrusted",
      execution: "inline",
    },
    {
      summary: `Request turn-scoped ${supportsNetwork ? "file or network" : "file"} authority before an operation needs it.`,
      constraints: ["Authority is limited to this logical turn and cannot weaken protected-path denies."],
    },
  );
}
