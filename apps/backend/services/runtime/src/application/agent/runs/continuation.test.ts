import assert from "node:assert/strict";
import test from "node:test";

import type { UIMessage } from "ai";

import { mergeClientContinuation } from "./continuation.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

const clientMetadata = {
  agent: {
    capability: "interaction",
    effect: "none",
    execution: "client",
    source: "builtin",
    trust: "closed",
    uiKind: "ask-user",
  },
};

function message(part: Record<string, unknown>): AnyUIMessage {
  return { id: "assistant", role: "assistant", parts: [part] } as AnyUIMessage;
}

function awaiting(overrides: Record<string, unknown> = {}): AnyUIMessage {
  return message({
    type: "tool-ask_user",
    toolCallId: "call",
    state: "input-available",
    input: {
      questions: [
        {
          id: "choice",
          question: "Choose",
          header: "Choice",
          options: [
            { label: "A", description: "First option" },
            { label: "B", description: "Second option" },
          ],
        },
      ],
    },
    toolMetadata: clientMetadata,
    ...overrides,
  });
}

function answer(overrides: Record<string, unknown> = {}): AnyUIMessage {
  return message({
    ...(awaiting().parts[0] as object),
    state: "output-available",
    output: {
      ok: true,
      status: "completed",
      data: { answers: { choice: { answers: ["A"] } } },
    },
    ...overrides,
  });
}

test("a valid client tool result replaces only the awaited tool state", () => {
  const merged = mergeClientContinuation(awaiting(), answer());
  assert.equal((merged.parts[0] as { state: string }).state, "output-available");
});

test("an earlier completed tool snapshot cannot block a later approval response", () => {
  const completed = {
    type: "tool-bash",
    toolCallId: "completed",
    state: "output-available",
    input: { command: "pwd" },
    output: { ok: true, status: "completed", data: { output: "/workspace" } },
  };
  const persisted = {
    id: "assistant",
    role: "assistant",
    parts: [
      completed,
      { type: "step-start" },
      awaiting({ state: "approval-requested", approval: { id: "approval" } }).parts[0],
    ],
  } as AnyUIMessage;
  const client = structuredClone(persisted);
  (client.parts[0] as { output: unknown }).output = { stale: "live stream snapshot" };
  client.parts[2] = awaiting({
    state: "approval-responded",
    approval: { id: "approval", approved: true },
  }).parts[0]!;

  const merged = mergeClientContinuation(persisted, client);

  assert.deepEqual(merged.parts[0], completed);
  assert.equal((merged.parts[2] as { state: string }).state, "approval-responded");
});

test("static and dynamic tool identity cannot be changed", () => {
  assert.throws(
    () => mergeClientContinuation(awaiting(), answer({ type: "dynamic-tool", toolName: "server_tool" })),
    /tool|overwrite|identity/i,
  );
});

for (const [name, override] of [
  ["input", { input: { questions: [] } }],
  ["tool metadata", { toolMetadata: { agent: { execution: "inline" } } }],
  ["provider execution", { providerExecuted: true }],
] as const) {
  test(`${name} is immutable in a client continuation`, () => {
    assert.throws(() => mergeClientContinuation(awaiting(), answer(override)), /tool|overwrite|immutable|client/i);
  });
}

test("server and provider executed tools cannot receive client supplied output", () => {
  const persisted = awaiting({
    type: "dynamic-tool",
    toolName: "server_tool",
    toolMetadata: { agent: { ...clientMetadata.agent, execution: "inline" } },
  });
  const client = answer({
    type: "dynamic-tool",
    toolName: "server_tool",
    toolMetadata: { agent: { ...clientMetadata.agent, execution: "inline" } },
  });
  assert.throws(() => mergeClientContinuation(persisted, client), /client|execution|tool/i);

  assert.throws(
    () => mergeClientContinuation(awaiting({ providerExecuted: true }), answer({ providerExecuted: true })),
    /provider|client|execution/i,
  );
});

test("approval response must preserve the server approval id and call identity", () => {
  const persisted = awaiting({ state: "approval-requested", approval: { id: "approval-one" } });
  const client = awaiting({
    state: "approval-responded",
    approval: { id: "approval-two", approved: true },
  });
  assert.throws(() => mergeClientContinuation(persisted, client), /approval|identity|overwrite/i);
});

test("SDK-native approval decisions may add the optional user reason", () => {
  const persisted = awaiting({ state: "approval-requested", approval: { id: "approval-one" } });

  for (const reason of [undefined, "needed for this task"]) {
    const client = awaiting({
      state: "approval-responded",
      approval: { id: "approval-one", approved: true, reason },
    });
    assert.doesNotThrow(() => mergeClientContinuation(persisted, client));
  }
});

test("approval response freezes future request descriptor fields", () => {
  const request = { id: "approval-one", futureConstraint: { scope: "exact-command" } };
  const persisted = awaiting({ state: "approval-requested", approval: request });
  const client = awaiting({
    state: "approval-responded",
    approval: { ...request, futureConstraint: { scope: "session" }, approved: true },
  });
  assert.throws(() => mergeClientContinuation(persisted, client), /approval|identity/i);
});

test("one continuation cannot submit the same tool call twice", () => {
  const response = answer().parts[0]!;
  const client = { ...answer(), parts: [response, structuredClone(response)] } as AnyUIMessage;
  assert.throws(() => mergeClientContinuation(awaiting(), client), /duplicate|toolCallId/i);
});

test("preliminary client output is not a final answer", () => {
  assert.throws(() => mergeClientContinuation(awaiting(), answer({ preliminary: true })), /preliminary/i);
});

for (const [name, answers] of [
  ["unknown question", { invented: { answers: ["A"] } }],
  ["missing question", {}],
  ["multiple single choices", { choice: { answers: ["A", "B"] } }],
  ["empty answer", { choice: { answers: [" "] } }],
] as const) {
  test(`client answers reject ${name}`, () => {
    assert.throws(
      () =>
        mergeClientContinuation(awaiting(), answer({ output: { ok: true, status: "completed", data: { answers } } })),
      /answer|question|choice/i,
    );
  });
}

test("the browser cannot answer an automatic approval check", () => {
  const approval = { id: "automatic", isAutomatic: true };
  assert.throws(
    () =>
      mergeClientContinuation(
        awaiting({ state: "approval-requested", approval }),
        awaiting({ state: "approval-responded", approval: { ...approval, approved: true } }),
      ),
    /automatic/i,
  );
});

test("free-form answers are part of the ask_user protocol", () => {
  assert.doesNotThrow(() =>
    mergeClientContinuation(
      awaiting(),
      answer({
        output: { ok: true, status: "completed", data: { answers: { choice: { answers: ["another option"] } } } },
      }),
    ),
  );
});

function uiAwaiting(toolName: string, input: unknown): AnyUIMessage {
  return message({
    type: `tool-${toolName}`,
    toolCallId: `call-${toolName}`,
    state: "input-available",
    input,
    toolMetadata: { agent: { ...clientMetadata.agent, uiKind: "agent-ui" } },
  });
}

function uiAnswer(toolName: string, input: unknown, data: unknown): AnyUIMessage {
  return message({
    ...(uiAwaiting(toolName, input).parts[0] as object),
    state: "output-available",
    output: { ok: true, status: "completed", data },
  });
}

test("UI SDK snapshot, query, and act results use the existing client continuation", () => {
  const options = { allowUiAgentTools: true };
  assert.doesNotThrow(() => mergeClientContinuation(uiAwaiting("snapshot", {}), uiAnswer("snapshot", {}, []), options));
  assert.doesNotThrow(() =>
    mergeClientContinuation(
      uiAwaiting("query", { within: "页面风格" }),
      uiAnswer("query", { within: "页面风格" }, { error: "not found" }),
      options,
    ),
  );
  const actInput = { steps: [{ ref: "页面标题", action: "setValue", args: ["New title"] }] };
  assert.doesNotThrow(() =>
    mergeClientContinuation(
      uiAwaiting("act", actInput),
      uiAnswer("act", actInput, { appeared: [], values: { 页面标题: "New title" }, steps: [], ok: true }),
      options,
    ),
  );
});

test("UI SDK client tools reject malformed results and unknown error continuations", () => {
  assert.throws(
    () =>
      mergeClientContinuation(uiAwaiting("snapshot", {}), uiAnswer("snapshot", {}, { invented: true }), {
        allowUiAgentTools: true,
      }),
    /snapshot.*invalid output/i,
  );
  const unknown = uiAwaiting("invented", {});
  const error = message({
    ...(unknown.parts[0] as object),
    state: "output-error",
    errorText: "failed",
  });
  assert.throws(() => mergeClientContinuation(unknown, error), /no registered result validator/i);
});
