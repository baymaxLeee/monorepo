import assert from "node:assert/strict";
import test from "node:test";

import { CodexTurnServiceRegistry } from "./turn-services.js";

test("one logical Turn reuses services across attempts and terminal cleanup replaces them", async () => {
  const registry = new CodexTurnServiceRegistry();
  const first = registry.forTurn("turn");
  assert.equal(registry.forTurn("turn"), first);

  await registry.closeTurn("turn");
  const next = registry.forTurn("turn");
  assert.notEqual(next, first);

  await registry.close();
});
