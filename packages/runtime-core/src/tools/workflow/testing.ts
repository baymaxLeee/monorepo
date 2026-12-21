import { toJsonValue } from "../../harness/call-facts.js";
import type { ProgramCursor } from "../../hosts/fenced/storage.js";
import { isToolOutcome } from "../core/outcome.js";
import { type AgentToolManifest, type RuntimeToolExecutionOptions } from "../core/types.js";
import { createWorkflowManifest } from "./manifest.js";
import { type Child, runProgramStep, programFailure } from "./program.js";

/** Simulates an approving host for isolated adapter tests. The runner never executes a tool itself. */
export function testWorkflow(manifests: readonly AgentToolManifest[]) {
  const manifest = createWorkflowManifest();

  const execute = async (value: unknown, options: RuntimeToolExecutionOptions) => {
    const children: Child[] = [];
    let cursor: ProgramCursor | undefined;
    const { toolCallId: callId, abortSignal: signal } = options;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const result = await runProgramStep(value, manifests, children, {
          callId,
          sessionId: "fixture",
          catalogRevision: "fixture",
          cursor,
          signal,
        });
        if (result.status === "completed") return { ok: true, status: "completed", data: result.data };
        cursor = result.cursor;
        for (const { manifest: m, input, ordinal, program } of result.calls) {
          const childOptions: RuntimeToolExecutionOptions = {
            ...options,
            parentCallId: callId,
            toolCallId: callId + ":tool-" + (ordinal + 1),
          };
          const output = await m.tool!.execute!(input as never, childOptions);
          children.push({
            program,
            ordinal,
            capability: { kind: "tool", name: m.name },
            output: toJsonValue(output),
            outcome: isToolOutcome(output) && output.status === "completed" ? "completed" : "failed",
          });
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      return {
        ok: false,
        status: "failed",
        error: programFailure(
          error,
          children.filter((c) => c.outcome === "completed").map((c) => c.capability.name),
        ),
      };
    }
  };
  return { ...manifest, tool: { ...manifest.tool!, execute } };
}
