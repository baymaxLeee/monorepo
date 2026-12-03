import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../core/manifest.js";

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

export const requestPermissionsArgs = z.strictObject({
  permissions: permissionAuthoritySchema,
  reason: z.string().trim().min(1).max(2000).optional(),
});

export type RequestPermissionsInput = z.infer<typeof requestPermissionsArgs>;

export function createRequestPermissionsTool(network: "enabled" | "unsupported") {
  const supportsNetwork = network !== "unsupported";
  const networkDescription =
    network === "enabled" ? " and turn on HTTP(S) network access while retaining filesystem isolation" : "";
  return defineAgentTool(
    "request_permissions",
    tool({
      description: `Request additional file authority${networkDescription}. The approval response sets the grant duration. Use absolute file paths.`,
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
      constraints: ["Authority cannot weaken protected-path denies."],
    },
  );
}
