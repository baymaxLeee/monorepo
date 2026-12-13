import assert from "node:assert/strict";
import test from "node:test";

import { manifestsToTools } from "../../../tools/core/manifest.js";
import { createInteractionToolManifests } from "../../../tools/interaction/ask-user.js";
import { createUIAgentToolManifests } from "../../../tools/interaction/ui-agent.js";
import { recordModelResult, type ModelStepEvent } from "./response.js";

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
      [],
    );
    const part = result.parts?.[0];
    assert.equal(part?.type, "call");
    if (part?.type === "call") assert.equal(part.call.kind, "control");
  }
});

test("child model results reject root-only client tools without opening an Interaction", () => {
  const tools = manifestsToTools([...createInteractionToolManifests(), ...createUIAgentToolManifests()]);
  const event = {
    content: [
      {
        type: "tool-call",
        toolCallId: "call-ask-user",
        toolName: "ask_user",
        input: {
          questions: [
            {
              id: "decision",
              header: "Decision",
              question: "Choose one.",
              options: [{ label: "A", description: "Choose A." }],
            },
          ],
        },
      },
    ],
    finishReason: "tool-calls",
    response: { id: "generation" },
    usage: {},
  } as ModelStepEvent;

  const root = recordModelResult(
    "root-session",
    "root-turn",
    0,
    event,
    { reasoningIds: () => [], file: () => undefined } as never,
    tools,
    [],
  );
  const child = recordModelResult(
    "child-session",
    "child-turn",
    0,
    event,
    { reasoningIds: () => [], file: () => undefined } as never,
    tools,
    ["ask_user", "snapshot", "query", "act"],
  );

  const rootPart = root.parts?.[0];
  assert.equal(rootPart?.type, "call");
  if (rootPart?.type === "call") {
    assert.equal(rootPart.call.inputError, undefined);
    assert.equal(rootPart.interaction?.request.kind, "question");
  }

  const childPart = child.parts?.[0];
  assert.equal(childPart?.type, "call");
  if (childPart?.type === "call") {
    assert.deepEqual(childPart.call.inputError, {
      code: "ROOT_CAPABILITY_RESTRICTED",
      message: "ask_user can only be used by the root agent",
    });
    assert.equal(childPart.interaction, undefined);
  }

  const ui = recordModelResult(
    "child-session",
    "child-turn",
    1,
    {
      content: [{ type: "tool-call", toolCallId: "call-snapshot", toolName: "snapshot", input: {} }],
      finishReason: "tool-calls",
      response: { id: "generation-2" },
      usage: {},
    } as ModelStepEvent,
    { reasoningIds: () => [], file: () => undefined } as never,
    tools,
    ["ask_user", "snapshot", "query", "act"],
  );
  const uiPart = ui.parts?.[0];
  assert.equal(uiPart?.type, "call");
  if (uiPart?.type === "call") {
    assert.deepEqual(uiPart.call.inputError, {
      code: "ROOT_CAPABILITY_RESTRICTED",
      message: "snapshot can only be used by the root agent",
    });
    assert.equal(uiPart.interaction, undefined);
  }
});
