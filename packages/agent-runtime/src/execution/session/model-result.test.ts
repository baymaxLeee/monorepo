import assert from "node:assert/strict";
import test from "node:test";

import { recordModelResult, type ModelStepEvent } from "./model-result.js";

test("delegation wait and interrupt calls are recorded as control capabilities", () => {
  for (const toolName of ["wait_agent", "interrupt_agent"]) {
    const result = recordModelResult(
      "session",
      "turn",
      0,
      {
        content: [{ type: "tool-call", toolCallId: `call-${toolName}`, toolName, input: {} }],
        finishReason: "tool-calls",
        response: { id: "generation" },
        usage: {},
      } as ModelStepEvent,
      { reasoningIds: () => [], file: () => undefined } as never,
      {},
    );
    const part = result.parts?.[0];
    assert.equal(part?.type, "call");
    if (part?.type === "call") assert.equal(part.call.kind, "control");
  }
});
