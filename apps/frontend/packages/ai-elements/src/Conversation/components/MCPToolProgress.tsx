import { Progress } from "@repo/design-system/shadcn/progress";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { z } from "zod";

import { isMCPTool } from "../lib/conversation-messages";
import type { ToolOutcome } from "../lib/tool-outcome";

const snapshot = z.object({
  progress: z.number(),
  total: z.number().optional(),
  message: z.string().optional(),
});

export function readMCPProgress(part: ToolUIPart | DynamicToolUIPart, outcome: ToolOutcome | null) {
  if (part.state !== "output-available" || !part.preliminary || outcome?.status !== "running" || !isMCPTool(part))
    return undefined;
  return snapshot.safeParse(outcome.progress).data;
}

export function MCPToolProgress({ progress, total, message }: z.infer<typeof snapshot>) {
  const amount = total === undefined ? String(progress) : `${progress} / ${total}`;
  return (
    <div className="max-w-md space-y-1.5 text-compact">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 basis-28 whitespace-pre-wrap wrap-anywhere">
          {message?.trim() || "当前进度"}
        </span>
        <span className="max-w-full wrap-anywhere tabular-nums">{amount}</span>
      </div>
      {total !== undefined && total > 0 && progress >= 0 && progress <= total && (
        <Progress aria-label="工具进度" aria-valuetext={amount} value={progress} max={total} />
      )}
    </div>
  );
}
