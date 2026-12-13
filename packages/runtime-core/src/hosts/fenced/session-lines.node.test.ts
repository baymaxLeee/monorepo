import assert from "node:assert/strict";
import test from "node:test";

import { freezeJson } from "../../protocol/canonical.js";

test("projection freezes kept entries deeply even when storage freezes them shallowly", () => {
  const value = Object.freeze({ messages: [{ content: "hello" }] });
  const kept = freezeJson(value);
  assert.throws(() => {
    kept.messages[0]!.content = "changed";
  }, TypeError);
  assert.equal(freezeJson(kept), kept);
});
