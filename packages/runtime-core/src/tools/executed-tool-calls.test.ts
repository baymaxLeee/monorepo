import assert from "node:assert/strict";
import test from "node:test";

import type { RuntimeHostOperationRecord, RuntimeHostOperationStore } from "../hosts/fenced/storage.js";
import type { EffectRow } from "../protocol/session-projection/tables.js";
import { OperationRegistry } from "./executed-tool-calls.js";

function effect(evidence: Awaited<ReturnType<OperationRegistry["dispatch"]>>): EffectRow {
  return {
    effectId: "effect-1",
    callId: "call-1",
    attemptId: "attempt-1",
    operationId: "operation-1",
    effectClass: "write",
    inputDigest: "input-1",
    status: "dispatched",
    introducedAt: 1,
    introducedIndex: 0,
    startedAt: "2026-12-04T00:00:00.000Z",
    hostExecutionId: evidence.hostExecutionId,
    hostIncarnation: evidence.hostIncarnation,
    hostCapabilityDigest: evidence.hostCapabilityDigest,
  };
}

class MemoryOperationStore implements RuntimeHostOperationStore {
  readonly records = new Map<string, RuntimeHostOperationRecord>();
  async dispatchHostOperation(_sessionId: string, operation: RuntimeHostOperationRecord) {
    const existing = this.records.get(operation.operationId);
    if (existing) return { admitted: false, operation: existing };
    this.records.set(operation.operationId, operation);
    return { admitted: true, operation };
  }
  async settleHostOperation(
    _sessionId: string,
    operationId: string,
    owner: Pick<RuntimeHostOperationRecord, "hostExecutionId" | "hostIncarnation">,
    settlement: Pick<RuntimeHostOperationRecord, "state" | "output" | "modelOutput" | "error" | "endedAt">,
  ) {
    const existing = this.records.get(operationId);
    if (!existing) throw new Error("operation was not started");
    if (existing.hostExecutionId !== owner.hostExecutionId || existing.hostIncarnation !== owner.hostIncarnation)
      throw new Error("host operation terminal write lost physical owner fencing");
    const next = { ...existing, ...settlement };
    this.records.set(operationId, next);
    return next;
  }
  async loadHostOperation(_sessionId: string, operationId: string) {
    return this.records.get(operationId) ?? null;
  }
}

test("operation inspection reuses durable evidence across host incarnations", async () => {
  const store = new MemoryOperationStore();
  const registry = new OperationRegistry("session-1", store);
  const evidence = await registry.dispatch("operation-1", "input-1", "capability-1");
  const row = effect(evidence);

  assert.deepEqual(await registry.inspect(row, "capability-1"), {
    state: "running",
    hostExecutionId: evidence.hostExecutionId,
  });
  assert.deepEqual(await registry.dispatch("operation-1", "input-1", "capability-1"), {
    ...evidence,
    admitted: false,
  });
  await assert.rejects(registry.dispatch("operation-1", "different", "capability-1"), /different input/);

  const interrupted = new OperationRegistry("session-1", store);
  assert.deepEqual(await interrupted.inspect(row, "capability-1"), {
    state: "unknown",
    reason: {
      code: "HOST_OPERATION_INTERRUPTED",
      message: "Operation operation-1 was running in a previous host incarnation",
    },
  });

  await registry.complete("operation-1", evidence, { ok: true }, { type: "json", value: { ok: true } });
  assert.deepEqual(await registry.inspect(row, "capability-1"), {
    state: "completed",
    output: { ok: true },
    modelOutput: { type: "json", value: { ok: true } },
  });

  const restarted = new OperationRegistry("session-1", store);
  assert.deepEqual(await restarted.inspect(row, "capability-1"), {
    state: "completed",
    output: { ok: true },
    modelOutput: { type: "json", value: { ok: true } },
  });

  for (const field of ["inputDigest", "hostCapabilityDigest", "hostExecutionId", "hostIncarnation"] as const) {
    assert.equal((await restarted.inspect({ ...row, [field]: "other" }, "capability-1")).state, "unknown");
  }

  const cancelledEvidence = await restarted.dispatch("operation-2", "input-2", "capability-1");
  const cancelledRow = { ...row, operationId: "operation-2", ...cancelledEvidence };
  await restarted.cancel("operation-2", cancelledEvidence, "user cancelled");
  assert.deepEqual(await restarted.inspect(cancelledRow, "capability-1"), { state: "cancelled" });
});

test("a claimed Effect with no host evidence is definitely not started", async () => {
  const store = new MemoryOperationStore();
  const registry = new OperationRegistry("session-1", store);
  const claimed = {
    effectId: "effect-1",
    callId: "call-1",
    attemptId: "attempt-1",
    operationId: "operation-1",
    effectClass: "write",
    inputDigest: "input-1",
    status: "claimed",
    introducedAt: 1,
    introducedIndex: 0,
    startedAt: "2026-12-04T00:00:00.000Z",
  } as const satisfies EffectRow;

  assert.deepEqual(await registry.inspect(claimed, "capability-1"), { state: "not-started" });
});

test("an existing operation is never dispatched into physical execution twice", async () => {
  const store = new MemoryOperationStore();
  const registry = new OperationRegistry("session-1", store);
  await registry.dispatch("operation-1", "input-1", "capability-1");
  let executions = 0;
  await assert.rejects(
    registry.run(
      {
        operationId: "operation-1",
        inputDigest: "input-1",
        hostCapabilityDigest: "capability-1",
      },
      async () => undefined,
      async () => {
        executions++;
        return { output: null, modelOutput: null };
      },
    ),
    /already accepted/,
  );
  assert.equal(executions, 0);
});
