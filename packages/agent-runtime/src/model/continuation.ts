import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";

export interface ModelStepResult {
  providerMetadata?: unknown;
  response: { id?: string };
}

export type StoredResponseContinuationMode = "full" | "incremental" | "stateless";

/** Bounded diagnostics for why a stored Responses chain was not reused. */
export type StoredResponseContinuationResetReason =
  | "no_previous_response"
  | "provider_changed"
  | "model_changed"
  | "binding_changed"
  | "response_incomplete"
  | "response_id_mismatch"
  | "history_mismatch"
  | "context_limit"
  | "history_replaced"
  | "stateless_replay"
  | "input_not_incremental"
  | "response_id_missing";

export type StoredResponseContinuationDecision =
  | { mode: "incremental"; params: LanguageModelV4CallOptions }
  | { mode: "full"; reason: "input_not_incremental" };

export interface StoredResponseContinuationObservation {
  mode: StoredResponseContinuationMode;
  resetReason: StoredResponseContinuationResetReason | null;
  parentResponseId: string | null;
}

/** Provider-owned stored-response semantics. The runtime kernel keeps the
 * continuation token opaque and delegates every wire-level transformation. */
export interface StoredModelContinuation {
  /** Opaque identity of the endpoint, model and wire-protocol revision. */
  readonly binding: string;
  prepareStatelessCall(params: LanguageModelV4CallOptions): LanguageModelV4CallOptions;
  prepareCall(params: LanguageModelV4CallOptions, previousResponseId: string): StoredResponseContinuationDecision;
  responseId(event: ModelStepResult): string | null;
}

/**
 * Owns one provider-stored Responses chain. A response id advances only after a
 * completed sample; history replacement and stateless replay clear it before
 * another request can observe the stale cursor.
 */
export class StoredResponseChain {
  readonly #dialect: StoredModelContinuation;
  #previousResponseId: string | null;
  #nextResetReason: StoredResponseContinuationResetReason | null;
  #latestResponseId: string | null = null;
  #latestParentResponseId: string | null;
  #current: StoredResponseContinuationObservation;

  constructor(
    dialect: StoredModelContinuation,
    initial: {
      previousResponseId?: string | null;
      resetReason?: StoredResponseContinuationResetReason | null;
    } = {},
  ) {
    this.#dialect = dialect;
    this.#previousResponseId = initial.previousResponseId ?? null;
    this.#latestParentResponseId = this.#previousResponseId;
    this.#nextResetReason = this.#previousResponseId ? null : (initial.resetReason ?? "no_previous_response");
    this.#current = {
      mode: this.#previousResponseId ? "incremental" : "full",
      resetReason: this.#nextResetReason,
      parentResponseId: this.#previousResponseId,
    };
  }

  prepareCall(params: LanguageModelV4CallOptions, options: { stateless?: boolean } = {}): LanguageModelV4CallOptions {
    if (options.stateless) {
      this.#previousResponseId = null;
      this.#nextResetReason = "stateless_replay";
      this.#current = { mode: "stateless", resetReason: "stateless_replay", parentResponseId: null };
      return this.#dialect.prepareStatelessCall(params);
    }

    if (this.#previousResponseId) {
      const parentResponseId = this.#previousResponseId;
      const decision = this.#dialect.prepareCall(params, parentResponseId);
      if (decision.mode === "incremental") {
        this.#current = { mode: "incremental", resetReason: null, parentResponseId };
        return decision.params;
      }
      this.#previousResponseId = null;
      this.#nextResetReason = decision.reason;
    }

    this.#current = {
      mode: "full",
      resetReason: this.#nextResetReason ?? "no_previous_response",
      parentResponseId: null,
    };
    return params;
  }

  complete(event: ModelStepResult): {
    responseId: string | null;
    parentResponseId: string | null;
    continuation: StoredResponseContinuationObservation;
  } {
    const continuation = this.#current;
    const responseId = continuation.mode === "stateless" ? null : this.#dialect.responseId(event);
    this.#latestResponseId = responseId;
    this.#latestParentResponseId = continuation.parentResponseId;
    if (responseId) {
      this.#previousResponseId = responseId;
      this.#nextResetReason = null;
    } else {
      this.#previousResponseId = null;
      this.#nextResetReason = continuation.mode === "stateless" ? "stateless_replay" : "response_id_missing";
      this.#current = { ...continuation, resetReason: this.#nextResetReason };
    }
    return { responseId, parentResponseId: continuation.parentResponseId, continuation };
  }

  reset(reason: StoredResponseContinuationResetReason): void {
    this.#previousResponseId = null;
    this.#nextResetReason = reason;
    this.#current = { mode: "full", resetReason: reason, parentResponseId: null };
  }

  current(): StoredResponseContinuationObservation {
    return this.#current;
  }

  lineage(): { responseId: string | null; parentResponseId: string | null } {
    return { responseId: this.#latestResponseId, parentResponseId: this.#latestParentResponseId };
  }
}
