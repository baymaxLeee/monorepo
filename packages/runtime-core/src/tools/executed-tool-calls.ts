import { randomUUID } from "node:crypto";

import type { RuntimeHostOperationRecord, RuntimeHostOperationStore } from "../hosts/fenced/storage.js";
import type { EffectRow } from "../protocol/session-projection/tables.js";
import type { EffectInspection } from "./orchestrator.js";

export interface HostDispatchEvidence {
  readonly hostExecutionId: string;
  readonly hostIncarnation: string;
  readonly hostCapabilityDigest: string;
}

export interface HostOperationAdmission extends HostDispatchEvidence {
  readonly admitted: boolean;
}

export interface HostOperationResult<MODEL_OUTPUT = unknown> {
  readonly output: unknown;
  readonly modelOutput: MODEL_OUTPUT;
}

/** Durable physical-operation registry. The Session journal remains the only
 * semantic state machine; this store only proves what the host actually ran. */
export class OperationRegistry {
  readonly incarnation = randomUUID();

  constructor(
    private readonly sessionId: string,
    private readonly store: RuntimeHostOperationStore,
  ) {}

  async dispatch(operationId: string, inputDigest: string, capabilityDigest: string): Promise<HostOperationAdmission> {
    const proposed: RuntimeHostOperationRecord = {
      operationId,
      inputDigest,
      hostExecutionId: `${this.incarnation}:${operationId}`,
      hostIncarnation: this.incarnation,
      hostCapabilityDigest: capabilityDigest,
      state: "running",
      dispatchedAt: new Date().toISOString(),
    };
    const admission = await this.store.dispatchHostOperation(this.sessionId, proposed);
    if (
      admission.operation.operationId !== operationId ||
      admission.operation.inputDigest !== inputDigest ||
      admission.operation.hostCapabilityDigest !== capabilityDigest
    )
      throw new Error("operation identity was reused for different input");
    return { ...admission.operation, admitted: admission.admitted };
  }

  async complete(
    operationId: string,
    owner: HostDispatchEvidence,
    output: unknown,
    modelOutput?: unknown,
  ): Promise<void> {
    await this.store.settleHostOperation(this.sessionId, operationId, owner, {
      state: "completed",
      output,
      modelOutput,
      endedAt: new Date().toISOString(),
    });
  }

  async fail(operationId: string, owner: HostDispatchEvidence, error: unknown): Promise<void> {
    await this.store.settleHostOperation(this.sessionId, operationId, owner, {
      state: "failed",
      endedAt: new Date().toISOString(),
      error: {
        code:
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : "HOST_EXECUTION_FAILED",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }

  async cancel(operationId: string, owner: HostDispatchEvidence, reason?: string): Promise<void> {
    await this.store.settleHostOperation(this.sessionId, operationId, owner, {
      state: "cancelled",
      endedAt: new Date().toISOString(),
      ...(reason ? { error: { code: "HOST_EXECUTION_CANCELLED", message: reason } } : {}),
    });
  }

  async run<T extends HostOperationResult>(
    input: {
      readonly operationId: string;
      readonly inputDigest: string;
      readonly hostCapabilityDigest: string;
      readonly signal?: AbortSignal;
    },
    onDispatched: (evidence: HostDispatchEvidence) => Promise<void>,
    execute: () => Promise<T>,
  ): Promise<T> {
    input.signal?.throwIfAborted();
    const admission = await this.dispatch(input.operationId, input.inputDigest, input.hostCapabilityDigest);
    const evidence: HostDispatchEvidence = {
      hostExecutionId: admission.hostExecutionId,
      hostIncarnation: admission.hostIncarnation,
      hostCapabilityDigest: admission.hostCapabilityDigest,
    };
    if (!admission.admitted) {
      const error = new Error(`Operation ${input.operationId} was already accepted by a physical Host`);
      Object.assign(error, { code: "HOST_OPERATION_ALREADY_DISPATCHED" });
      throw error;
    }
    try {
      await onDispatched(evidence);
    } catch (error) {
      await this.fail(input.operationId, evidence, error);
      throw error;
    }
    let terminal: T;
    try {
      input.signal?.throwIfAborted();
      terminal = await execute();
    } catch (error) {
      if (input.signal?.aborted)
        await this.cancel(input.operationId, evidence, String(input.signal.reason ?? "cancelled"));
      else await this.fail(input.operationId, evidence, error);
      throw error;
    }
    try {
      await this.complete(input.operationId, evidence, terminal.output, terminal.modelOutput);
    } catch (cause) {
      const receipt = await this.store.loadHostOperation(this.sessionId, input.operationId).catch(() => null);
      if (
        receipt?.state !== "completed" ||
        receipt.hostExecutionId !== evidence.hostExecutionId ||
        receipt.hostIncarnation !== evidence.hostIncarnation ||
        receipt.operationId !== input.operationId ||
        receipt.inputDigest !== input.inputDigest ||
        receipt.hostCapabilityDigest !== input.hostCapabilityDigest
      )
        throw Object.assign(new Error("Tool returned but its durable result could not be confirmed", { cause }), {
          code: "HOST_RESULT_UNCONFIRMED",
        });
    }
    return terminal;
  }

  async inspect(effect: EffectRow, capabilityDigest: string): Promise<EffectInspection> {
    const entry = await this.store.loadHostOperation(this.sessionId, effect.operationId);
    if (!entry) {
      if (effect.status === "claimed") return { state: "not-started" };
      return {
        state: "unknown",
        reason: {
          code: "HOST_OPERATION_EVIDENCE_MISSING",
          message: `Operation ${effect.operationId} has no durable host evidence`,
        },
      };
    }
    if (
      entry.operationId !== effect.operationId ||
      entry.inputDigest !== effect.inputDigest ||
      entry.hostCapabilityDigest !== capabilityDigest ||
      (effect.status === "dispatched" &&
        (entry.hostExecutionId !== effect.hostExecutionId ||
          entry.hostIncarnation !== effect.hostIncarnation ||
          entry.hostCapabilityDigest !== effect.hostCapabilityDigest))
    ) {
      return {
        state: "unknown",
        reason: { code: "HOST_OPERATION_IDENTITY_MISMATCH", message: "Host operation evidence changed identity" },
      };
    }
    if (entry.state === "running" && entry.hostIncarnation !== this.incarnation) {
      return {
        state: "unknown",
        reason: {
          code: "HOST_OPERATION_INTERRUPTED",
          message: `Operation ${effect.operationId} was running in a previous host incarnation`,
        },
      };
    }
    switch (entry.state) {
      case "running":
        return { state: "running", hostExecutionId: entry.hostExecutionId };
      case "completed":
        return { state: "completed", output: entry.output, modelOutput: entry.modelOutput };
      case "failed":
        return { state: "failed", error: entry.error! };
      case "cancelled":
        return { state: "cancelled" };
    }
  }
}
