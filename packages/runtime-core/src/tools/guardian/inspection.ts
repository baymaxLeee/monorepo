import { tool } from "ai";
import { z } from "zod";

import { estimateTextTokens } from "../../context/token-estimate.js";
import type { SandboxAttemptResult } from "../../unified-exec/sandbox-attempt.js";

export interface ReviewInspection {
  inputCapacity(): number;
  run(command: string, signal: AbortSignal): Promise<SandboxAttemptResult>;
}

const description =
  "Inspect local state in a read-only sandbox. No network, approval requests, interactive input or writes.";
const inputSchema = z.strictObject({ command: z.string().min(1) });
export const inspectionTokens = estimateTextTokens(
  JSON.stringify({ name: "bash", description, inputSchema: z.toJSONSchema(inputSchema) }),
);

export function inspectionTools(inspection: ReviewInspection, signal: AbortSignal) {
  return {
    bash: tool({
      description,
      inputSchema,
      execute: async ({ command }, options) => {
        const active = options.abortSignal ? AbortSignal.any([signal, options.abortSignal]) : signal;
        active.throwIfAborted();
        const result = await inspection.run(command, active);
        active.throwIfAborted();
        if (
          result.type !== "exit" ||
          result.outputMetadata?.stdout.truncated ||
          result.outputMetadata?.stderr.truncated
        )
          throw new Error("Read-only inspection did not return a complete result");
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      },
    }),
  };
}
