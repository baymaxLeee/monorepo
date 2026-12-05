import assert from "node:assert/strict";
import test from "node:test";

import type { UIMessageChunk } from "ai";

import { GenerationSteered, GenerationSteering } from "./generation-steering.js";

function steering() {
  const input = new AbortController();
  const generation = new GenerationSteering({ steeringSignal: input.signal });
  generation.begin();
  return { generation, input };
}

test("steering replaces a generation before visible output or tool input", () => {
  const { generation, input } = steering();
  input.abort(new GenerationSteered());
  assert.throws(() => generation.check(), GenerationSteered);
  generation.dispose();
});

test("infrastructure aborts are not rewritten as user steering", () => {
  const { generation, input } = steering();
  const failure = new Error("journal-subscription-failed");
  input.abort(failure);
  assert.throws(
    () => generation.check(),
    (error) => error === failure,
  );
  generation.dispose();
});

test("streamed tool input protects the current provider attempt", () => {
  const { generation, input } = steering();
  generation.beforeChunk({ type: "tool-input-start", toolCallId: "call", toolName: "bash" } as UIMessageChunk);
  input.abort(new GenerationSteered());
  assert.doesNotThrow(() => generation.check());
  generation.dispose();
});

test("discarding a provider attempt re-evaluates pending steering", () => {
  const { generation, input } = steering();
  generation.beforeChunk({ type: "tool-input-start", toolCallId: "call", toolName: "bash" } as UIMessageChunk);
  input.abort(new GenerationSteered());
  assert.throws(() => generation.discardAttempt(), GenerationSteered);
  generation.dispose();
});

test("visible text prevents replacement of the current Turn output", () => {
  const { generation, input } = steering();
  generation.beforeChunk({ type: "text-delta", id: "text", delta: "visible" } as UIMessageChunk);
  input.abort(new GenerationSteered());
  assert.doesNotThrow(() => generation.check());
  generation.dispose();
});
