import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import type { ExtensionTool } from "../../src/extension.js";
import { publishReport, type ReportHost } from "./lark.js";
import { request } from "./report.js";

export type { ReportHost };
export { reportParentToken } from "./lark.js";
export const inspectionExtension = {
  instructions:
    "Load this plugin's i18n-inspect skill for Doubao Work audits or exports. For live UI work also activate browser@builtin. Publish only when the task authorizes a Feishu report.",
  activate: (host: ReportHost | undefined) => host,
  tools: [
    {
      name: "publish_report",
      description:
        "Publish reports/i18n-<date>-<environment>.md with its referenced PNGs to Feishu and verify the pictures. The plugin creates a timestamped child page under the fixed Doubao Work internationalization report root. Only supply the audit date and environment.",
      inputSchema: z.toJSONSchema(request, { target: "draft-7" }) as JSONSchema7,
      effect: "write",
      approval: "once",
      execute: publishReport,
    } satisfies ExtensionTool<ReportHost | undefined>,
  ],
};
