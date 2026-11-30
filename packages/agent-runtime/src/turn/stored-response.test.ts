import assert from "node:assert/strict";
import test from "node:test";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";

import { StoredResponseChain, type StoredModelContinuation } from "./model-capabilities.js";

const params = {
  prompt: [{ role: "user", content: [{ type: "text", text: "continue" }] }],
} as LanguageModelV4CallOptions;

function dialect(input: { continue: boolean; responseId?: string | null }): StoredModelContinuation {
  return {
    binding: "responses-binding",
    prepareStatelessCall: (call) => call,
    prepareCall: (call, previousResponseId) =>
      input.continue
        ? {
            mode: "incremental",
            params: {
              ...call,
              providerOptions: { openai: { previousResponseId } },
            },
          }
        : { mode: "full", reason: "input_not_incremental" },
    responseId: () => input.responseId ?? null,
  };
}

test("stored response chain advances only after a completed response", () => {
  const chain = new StoredResponseChain(dialect({ continue: true, responseId: "response-2" }), {
    previousResponseId: "response-1",
  });

  const prepared = chain.prepareCall(params);
  assert.equal(prepared.providerOptions?.openai?.previousResponseId, "response-1");
  assert.deepEqual(chain.current(), {
    mode: "incremental",
    resetReason: null,
    parentResponseId: "response-1",
  });
  assert.deepEqual(chain.complete({ response: {} }), {
    responseId: "response-2",
    parentResponseId: "response-1",
    continuation: {
      mode: "incremental",
      resetReason: null,
      parentResponseId: "response-1",
    },
  });

  const next = chain.prepareCall(params);
  assert.equal(next.providerOptions?.openai?.previousResponseId, "response-2");
});

test("stored response chain falls back with a bounded reason and forgets the cursor", () => {
  const chain = new StoredResponseChain(dialect({ continue: false }), {
    previousResponseId: "response-1",
  });

  assert.equal(chain.prepareCall(params), params);
  assert.deepEqual(chain.current(), {
    mode: "full",
    resetReason: "input_not_incremental",
    parentResponseId: null,
  });
  chain.complete({ response: {} });
  assert.deepEqual(chain.current(), {
    mode: "full",
    resetReason: "response_id_missing",
    parentResponseId: null,
  });
});

test("history replacement and stateless replay cannot reuse an older response", () => {
  const chain = new StoredResponseChain(dialect({ continue: true, responseId: "ignored" }), {
    previousResponseId: "response-1",
  });

  chain.reset("history_replaced");
  assert.equal(chain.prepareCall(params), params);
  assert.equal(chain.current().resetReason, "history_replaced");

  assert.equal(chain.prepareCall(params, { stateless: true }), params);
  assert.deepEqual(chain.complete({ response: {} }), {
    responseId: null,
    parentResponseId: null,
    continuation: {
      mode: "stateless",
      resetReason: "stateless_replay",
      parentResponseId: null,
    },
  });
});
