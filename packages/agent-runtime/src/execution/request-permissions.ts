import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../tools/core/manifest.js";
import type { AtomicToolExecutor } from "./atomic-tool-executor.js";
import type { AdditionalPermissionProfile } from "./permissions.js";

const paths = z.array(z.string().min(1)).min(1).max(32);
const networkPermission = z
  .strictObject({ enabled: z.boolean() })
  .transform((network) => (network.enabled ? { enabled: true as const } : undefined));

export const permissionAuthoritySchema = z
  .strictObject({
    file_system: z.strictObject({ read: paths.optional(), write: paths.optional() }).optional(),
    network: networkPermission.optional(),
  })
  .transform(({ network, ...authority }) => ({ ...authority, ...(network ? { network } : {}) }))
  .refine((authority) => Boolean(authority.file_system || authority.network), {
    message: "permission authority must include file or network access",
  });

export const requestPermissionsArgs = z
  .strictObject({
    file_system: z.strictObject({ read: paths.optional(), write: paths.optional() }).optional(),
    network: networkPermission.optional(),
    justification: z.string().trim().min(1).max(2000),
    scope: z.enum(["turn", "session"]).default("session"),
  })
  .transform(({ network, ...input }) => ({ ...input, ...(network ? { network } : {}) }))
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

export function createRequestPermissionsTool(executor: AtomicToolExecutor) {
  const network = executor.networkPermissionRequests;
  const supportsNetwork = network !== "unsupported";
  const networkDescription =
    network === "enabled" ? " and turn on HTTP(S) network access while retaining filesystem isolation" : "";
  return defineAgentTool(
    "request_permissions",
    tool({
      description: `Request additional file authority${networkDescription}. Session grants are reused by later turns in this session; use scope \"turn\" only for one-off authority. Use absolute file paths.`,
      inputSchema: requestPermissionsArgs,
    }),
    {
      capability: "files",
      effect: "none",
      trust: "private-untrusted",
      execution: "inline",
    },
    {
      summary: `Request reusable ${supportsNetwork ? "file or network" : "file"} authority before an operation needs it.`,
      constraints: ["Authority cannot weaken protected-path denies. Use turn scope for one-off access."],
    },
  );
}
