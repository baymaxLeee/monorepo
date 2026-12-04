import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../core/manifest.js";

const paths = z.array(z.string().min(1)).min(1).max(32);

export const permissionAuthoritySchema = z
  .strictObject({
    file_system: z.strictObject({ read: paths.optional(), write: paths.optional() }),
  })
  .refine(({ file_system }) => Boolean(file_system.read || file_system.write), {
    message: "permission authority must include file access",
  });

export const requestPermissionsArgs = z.strictObject({
  permissions: permissionAuthoritySchema,
  reason: z.string().trim().min(1).max(2000).optional(),
});

export type RequestPermissionsInput = z.infer<typeof requestPermissionsArgs>;

export function createRequestPermissionsTool() {
  return defineAgentTool(
    "request_permissions",
    tool({
      description:
        "Request additional exact file authority. The approval response sets the grant duration. Use absolute file paths.",
      inputSchema: requestPermissionsArgs,
    }),
    {
      capability: "files",
      effect: "none",
      trust: "private-untrusted",
      execution: "inline",
    },
    {
      summary: "Request reusable file authority before an operation needs it.",
      constraints: ["Authority cannot weaken protected-path denies."],
    },
  );
}
