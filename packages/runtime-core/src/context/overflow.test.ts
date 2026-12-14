import assert from "node:assert/strict";
import test from "node:test";

import { CommittedModelStreamError, isContextWindowExceeded } from "./overflow.js";

test("classifies only typed context-window failures", () => {
  assert.equal(isContextWindowExceeded({ code: "context_length_exceeded" }), true);
  assert.equal(isContextWindowExceeded({ data: { error: { code: "context_window_exceeded" } } }), true);
  assert.equal(isContextWindowExceeded({ statusCode: 400, message: "context is too long" }), false);
  assert.equal(isContextWindowExceeded(new Error("context window exceeded")), false);
});

test("only typed payload overflow before output can trigger reprojection", () => {
  assert.ok(isContextWindowExceeded({ statusCode: 413 }));
  assert.ok(isContextWindowExceeded({ code: "model_request_too_large" }));
  assert.equal(isContextWindowExceeded({ statusCode: 400, message: "413" }), false);
  assert.equal(isContextWindowExceeded(new CommittedModelStreamError("done", { cause: { statusCode: 413 } })), false);
});
