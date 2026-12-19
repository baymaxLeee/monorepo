import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest } from "../protocol/canonical.js";
import { emptySessionView, foldLine } from "../protocol/session-projection/index.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { assertSessionReadyForModel, projectSessionModelMessages } from "./messages.js";
import { closeUnder, supersede } from "./session-machine/cascade.js";
import { fact, toCommitLine, transition } from "./session-machine/commit.js";

const at = "2026-12-02T00:00:00.000Z";

function apply(view: SessionView, facts: Parameters<typeof transition>[0]): void {
  foldLine(view, toCommitLine(transition(facts), at), view.position);
}

test("projects active Turn ancestry, tool results, and steering in model order", async () => {
  const view = emptySessionView();
  const input = { path: "note.md" };
  apply(view, [
    fact("session.started", {}),
    fact("delivery.admitted", { deliveryId: "delivery-1" }),
    fact("turn.started", { cause: { deliveryId: "delivery-1" }, follows: null, turnId: "turn-1" }),
    fact("delivery.consumed", {
      deliveryId: "delivery-1",
      parts: [{ kind: "text", text: "make a note" }],
      turnId: "turn-1",
    }),
  ]);
  apply(view, [
    fact("model.requested", { modelRunId: "model-1", owner: { turnId: "turn-1" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model-1" }),
  ]);
  apply(view, [
    fact("call.requested", {
      callId: "call-1",
      capability: { kind: "tool", name: "write_file" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 1,
      owner: { modelRunId: "model-1" },
    }),
    fact("call.settled", {
      callId: "call-1",
      modelOutput: { type: "json", value: { ok: true } },
      outcome: "completed",
      output: { ok: true },
    }),
    fact("content.completed", {
      kind: "text",
      modelRunId: "model-1",
      ordinal: 0,
      partId: "part-1",
      phase: "narration",
      value: "working",
    }),
    fact("model.settled", { modelRunId: "model-1", outcome: "completed" }),
  ]);
  apply(view, [
    fact("delivery.admitted", { deliveryId: "delivery-2" }),
    fact("delivery.consumed", {
      deliveryId: "delivery-2",
      parts: [{ kind: "text", text: "also add a title" }],
      turnId: "turn-1",
    }),
  ]);

  assert.deepEqual(await projectSessionModelMessages(view), [
    { role: "user", content: [{ type: "text", text: "make a note" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "working" },
        { type: "tool-call", toolCallId: "call-1", toolName: "write_file", input },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "write_file",
          output: { type: "json", value: { ok: true } },
        },
      ],
    },
    { role: "user", content: [{ type: "text", text: "also add a title" }] },
  ]);
});

test("replays interrupted and superseded Calls from their durable closure reason", async () => {
  for (const outcome of ["abandoned", "interrupted"] as const) {
    const view = emptySessionView();
    apply(view, [
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("model.requested", { modelRunId: "m", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "m" }),
      fact("call.requested", {
        callId: "list",
        capability: { kind: "tool", name: "list_agents" },
        catalogRevision: "tools",
        executionOwner: "runtime",
        input: {},
        inputDigest: canonicalDigest({}),
        ordinal: 0,
        owner: { modelRunId: "m" },
      }),
      fact("model.settled", { modelRunId: "m", outcome: "completed" }),
    ]);
    const missingExecutionResult = structuredClone(view);
    apply(missingExecutionResult, [fact("call.settled", { callId: "list", outcome: "completed" })]);
    await assert.rejects(projectSessionModelMessages(missingExecutionResult), /no frozen model output/);
    const expected = outcome === "abandoned" ? "steered" : "turn-cancelled";
    const replay = structuredClone(view);
    apply(replay, [
      fact("call.settled", {
        callId: "list",
        modelOutput: { type: "error-text", value: expected },
        outcome,
        reason: expected,
      }),
    ]);
    apply(
      view,
      outcome === "abandoned"
        ? supersede(view, (ref) => ref.family === "call", "steered")
        : closeUnder(view, { family: "turn", id: "turn" }, "turn-cancelled"),
    );
    assert.equal(view.calls.list?.outcome, outcome);

    const messages = await projectSessionModelMessages(view);
    assert.deepEqual(await projectSessionModelMessages(replay), messages);
    assert.deepEqual(messages.at(-1), {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "list",
          toolName: "list_agents",
          output: { type: "error-text", value: expected },
        },
      ],
    });
  }
});

test("projects tool images for the current model without mutating the journal", async () => {
  const view = emptySessionView();
  const input = {};
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "capture" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
    fact("call.settled", {
      callId: "call",
      outcome: "completed",
      modelOutput: {
        type: "content",
        value: [
          { type: "text", text: "Captured a window" },
          { type: "file", mediaType: "image/png", data: { type: "data", data: "cGl4ZWxz" } },
          { type: "image-url", url: "https://example.com/preview" },
        ],
      },
    }),
  ]);
  const replay = async (supportsImageInput: boolean) =>
    JSON.stringify(await projectSessionModelMessages(view, { supportsImageInput }));
  const text = await replay(false);
  assert.match(text, /Captured a window/);
  assert.match(text, /Image omitted/);
  assert.doesNotMatch(text, /cGl4ZWxz|preview/);
  const vision = await replay(true);
  assert.match(vision, /cGl4ZWxz/);
  assert.match(vision, /preview/);
});

test("local approval acceptance blocks the next model until Runtime settles the Call", async () => {
  const view = emptySessionView();
  const input = { url: "https://example.com" };
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      approvalBinding: {
        actionDigest: "action",
        authorityDigest: "authority",
        callId: "call",
        inputDigest: canonicalDigest(input),
        policyRevision: "policy",
      },
      interactionId: "approval",
      request: { kind: "approval", prompt: "Allow network access?" },
      subject: { callId: "call" },
      subjectRevision: 1,
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);
  apply(view, [fact("interaction.settled", { interactionId: "approval", outcome: "accepted" })]);

  assert.throws(() => assertSessionReadyForModel(view, "turn"), /must settle before the next ModelRun/);

  const crossed = structuredClone(view);
  apply(crossed, [
    fact("delivery.admitted", { deliveryId: "next" }),
    fact("delivery.consumed", { deliveryId: "next", turnId: "turn", parts: [{ kind: "text", text: "real user" }] }),
  ]);
  await assert.rejects(projectSessionModelMessages(crossed), /missing-tool-result/);

  apply(view, [
    fact("call.settled", {
      callId: "call",
      modelOutput: { type: "json", value: { ok: true } },
      outcome: "completed",
      output: { ok: true },
    }),
  ]);
  assert.deepEqual(await projectSessionModelMessages(view), [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call", toolName: "bash", input }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call",
          toolName: "bash",
          output: { type: "json", value: { ok: true } },
        },
      ],
    },
  ]);
});

test("projects declined approvals with one execution-denied result", async () => {
  const view = emptySessionView();
  const input = { command: "curl example.com" };
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      approvalBinding: {
        actionDigest: "action",
        authorityDigest: "authority",
        callId: "call",
        inputDigest: canonicalDigest(input),
        policyRevision: "policy",
      },
      interactionId: "approval",
      request: { kind: "approval", prompt: "Allow?" },
      subject: { callId: "call" },
      subjectRevision: 1,
    }),
    fact("interaction.settled", { interactionId: "approval", outcome: "declined", reason: "no" }),
    fact("call.settled", {
      callId: "call",
      modelOutput: { type: "execution-denied", reason: "no" },
      outcome: "rejected",
      reason: "no",
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);

  const messages = await projectSessionModelMessages(view);
  assert.deepEqual(messages.at(-1), {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call",
        toolName: "bash",
        output: { type: "execution-denied", reason: "no" },
      },
    ],
  });
});

test("provider-executed approval keeps the native AI SDK exchange without a Runtime Attempt", async () => {
  const view = emptySessionView();
  const input = { city: "Shanghai" };
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "provider-call",
      capability: { kind: "tool", name: "weather" },
      catalogRevision: "catalog",
      executionOwner: "provider",
      input,
      inputDigest: canonicalDigest(input),
      inputSchemaInput: { city: " Shanghai " },
      ordinal: 0,
      owner: { modelRunId: "model" },
      providerOptions: { openai: { itemId: "item-1" } },
    }),
    fact("interaction.opened", {
      approvalBinding: {
        actionDigest: "action",
        authorityDigest: "authority",
        callId: "provider-call",
        inputDigest: canonicalDigest(input),
        policyRevision: "policy",
      },
      interactionId: "provider-approval",
      request: { kind: "approval", prompt: "Share location with the provider?" },
      subject: { callId: "provider-call" },
      subjectRevision: 1,
    }),
    fact("interaction.settled", { interactionId: "provider-approval", outcome: "accepted" }),
    fact("call.settled", {
      callId: "provider-call",
      providerResult: { modelRunId: "model", ordinal: 1 },
      modelOutput: { type: "text", value: "sunny" },
      outcome: "completed",
      output: { condition: "sunny" },
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);

  assert.equal(Object.keys(view.attempts).length, 0);
  assert.equal(Object.keys(view.effects).length, 0);
  assert.doesNotThrow(() => assertSessionReadyForModel(view, "turn"));
  assert.deepEqual(
    await projectSessionModelMessages(view, {
      signApproval: (request) => {
        assert.deepEqual(request, {
          approvalId: "provider-approval",
          input,
          toolCallId: "provider-call",
          toolName: "weather",
        });
        return "signed-provider-approval";
      },
    }),
    [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "provider-call",
            toolName: "weather",
            input,
            providerExecuted: true,
            providerOptions: { openai: { itemId: "item-1" } },
          },
          {
            type: "tool-approval-request",
            approvalId: "provider-approval",
            toolCallId: "provider-call",
            reason: "Share location with the provider?",
            signature: "signed-provider-approval",
            inputSchemaInput: { city: " Shanghai " },
          },
          {
            type: "tool-result",
            toolCallId: "provider-call",
            toolName: "weather",
            output: { type: "text", value: "sunny" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "provider-approval",
            approved: true,
            reason: undefined,
            providerExecuted: true,
          },
        ],
      },
    ],
  );
});

test("rebuild preserves interleaved response order, provider metadata, and frozen model output", async () => {
  const buildView = () => {
    const view = emptySessionView();
    const input = { path: "note.md" };
    apply(view, [
      fact("session.started", {}),
      fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
      fact("content.completed", {
        kind: "text",
        modelRunId: "model",
        ordinal: 0,
        partId: "text",
        phase: "narration",
        providerOptions: { openai: { itemId: "text-item" } },
        value: "checking",
      }),
      fact("call.requested", {
        callId: "call",
        capability: { kind: "tool", name: "read_file" },
        catalogRevision: "catalog",
        executionOwner: "runtime",
        input,
        inputDigest: canonicalDigest(input),
        ordinal: 1,
        owner: { modelRunId: "model" },
        providerOptions: { openai: { itemId: "call-item" } },
      }),
      fact("call.settled", {
        callId: "call",
        modelOutput: {
          type: "content",
          value: [
            {
              type: "text",
              text: "converted for the model",
              providerOptions: { openai: { itemId: "output-part" } },
            },
          ],
          providerOptions: { openai: { itemId: "output" } },
        },
        outcome: "completed",
        output: { hostPrivateShape: true },
        resultProviderOptions: { openai: { itemId: "result-item" } },
      }),
      fact("content.completed", {
        kind: "reasoning",
        modelRunId: "model",
        ordinal: 2,
        partId: "reasoning",
        phase: "narration",
        providerOptions: { openai: { itemId: "reasoning-item" } },
        value: "done",
      }),
      fact("model.settled", { modelRunId: "model", outcome: "completed" }),
    ]);
    return view;
  };

  const firstProjection = await projectSessionModelMessages(buildView());
  const restartedProjection = await projectSessionModelMessages(buildView());
  assert.deepEqual(restartedProjection, firstProjection);
  assert.deepEqual(firstProjection, [
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "checking",
          providerOptions: { openai: { itemId: "text-item" } },
        },
        {
          type: "tool-call",
          toolCallId: "call",
          toolName: "read_file",
          input: { path: "note.md" },
          providerOptions: { openai: { itemId: "call-item" } },
        },
        {
          type: "reasoning",
          text: "done",
          providerOptions: { openai: { itemId: "reasoning-item" } },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call",
          toolName: "read_file",
          output: {
            type: "content",
            value: [
              {
                type: "text",
                text: "converted for the model",
                providerOptions: { openai: { itemId: "output-part" } },
              },
            ],
            providerOptions: { openai: { itemId: "output" } },
          },
          providerOptions: { openai: { itemId: "result-item" } },
        },
      ],
    },
  ]);
});
