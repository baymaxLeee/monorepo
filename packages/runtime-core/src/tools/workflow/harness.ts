import { isDeepStrictEqual } from "node:util";

import type { Tool } from "ai";

import { canonicalDigest } from "#protocol/canonical.js";
import { isDispatchableCall } from "#protocol/session-projection/selectors.js";
import type { CallRow, SessionView } from "#protocol/session-projection/tables.js";

import { freezeToolResultOutput } from "../../execution/ai-sdk-values.js";
import { boundToolModelOutput } from "../../execution/tool-port/output-budget.js";
import { toJsonObject } from "../../harness/call-facts.js";
import type { HostTransitions } from "../../harness/session-machine/host-transitions.js";
import type { AgentToolManifest, RuntimeToolContext } from "../core/types.js";
import type { ToolRuntime } from "../orchestrator.js";
import { programEntry, programFailure, runProgramStep } from "./program.js";

function childrenOf(view: SessionView, callId: string) {
  return Object.values(view.calls)
    .filter((child) => "callId" in child.owner && child.owner.callId === callId)
    .sort((a, b) => a.ordinal - b.ordinal);
}

// A resumed action must still be covered by the exact batch and catalog that requested it.
export async function programChildVisible(
  view: SessionView,
  execution: HostTransitions,
  call: CallRow,
  parent: CallRow | undefined,
  manifest: AgentToolManifest | undefined,
  manifests: readonly AgentToolManifest[],
) {
  if (
    !parent ||
    !isDispatchableCall(parent) ||
    !manifests.some((m) => m.policy.codeModeCaller && m.name === parent.capability.name) ||
    !manifest ||
    !programEntry(manifest) ||
    !isDeepStrictEqual(toJsonObject(manifest.tool?.metadata), call.capability.metadata)
  )
    return false;
  const start = childrenOf(view, parent.callId).findLast((child) => child.program?.cursorDigest);
  if (!start || start.ordinal > call.ordinal) return false;
  const cursor = await execution.loadProgramCursor(parent.callId);
  return cursor?.callId === parent.callId && canonicalDigest(cursor) === start.program!.cursorDigest;
}

/** Only the durable parent advances the VM. Child calls use the ordinary executor. */
export function programCall(
  view: SessionView,
  execution: HostTransitions,
  call: CallRow,
  manifests: readonly AgentToolManifest[],
  definition: Tool<unknown, unknown, RuntimeToolContext>,
): NonNullable<ToolRuntime["invokeJournal"]> {
  const { callId } = call;
  return async (value, signal) => {
    if (!isDeepStrictEqual(value, call.input)) throw new Error("Invalid program execution binding");
    const children = childrenOf(view, callId);
    let result;
    try {
      result = await runProgramStep(value, manifests, children, {
        callId,
        sessionId: execution.sessionId,
        catalogRevision: call.catalogRevision,
        cursor: children.length ? await execution.loadProgramCursor(callId) : undefined,
        signal,
      });
    } catch (error) {
      signal?.throwIfAborted();
      const issue = programFailure(
        error,
        children.filter((child) => child.outcome === "completed").map((child) => child.capability.name),
      );
      return {
        output: { ok: false, status: "failed", error: issue },
        modelOutput: freezeToolResultOutput({ type: "error-text", value: issue.message }),
      };
    }
    signal?.throwIfAborted();
    if (result.status === "interrupted") {
      await execution.requestProgramCalls(
        result.cursor,
        result.calls.map(({ manifest: child, input, ordinal, program }) => ({
          callId: callId + ":tool-" + (ordinal + 1),
          owner: { callId },
          executionOwner: "runtime",
          catalogRevision: call.catalogRevision,
          capability: { name: child.name, kind: "tool", metadata: toJsonObject(child.tool!.metadata) },
          ordinal,
          input,
          program,
        })),
      );
      return;
    }
    const output = { ok: true, status: "completed", data: result.data };
    const modelOutput = await definition.toModelOutput!({ toolCallId: callId, input: value, output });
    return { output, modelOutput: freezeToolResultOutput(boundToolModelOutput(modelOutput)) };
  };
}
