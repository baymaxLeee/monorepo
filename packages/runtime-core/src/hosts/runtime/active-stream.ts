import type { UIMessageChunk } from "ai";

import { dataPartKey } from "./data-parts.js";
import type { RuntimeInteractionPresentationBinding } from "./ui-message.js";

interface ActiveDelta {
  start: number;
  delta?: number;
}

interface ActiveToolInput {
  indices: number[];
  delta?: number;
}

function isDataChunk(chunk: UIMessageChunk): chunk is Extract<UIMessageChunk, { type: `data-${string}` }> {
  return chunk.type.startsWith("data-");
}

function sameMessageStart(left: UIMessageChunk, right: Extract<UIMessageChunk, { type: "start" }>): boolean {
  return left.type === "start" && left.messageId === right.messageId;
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

// Mirrors the AI SDK's message metadata semantics: nested objects merge,
// arrays and primitives replace, and undefined updates are ignored.
function mergeSemanticObjects(base: unknown, overrides: unknown): unknown {
  if (!isMergeableObject(base) || !isMergeableObject(overrides)) return structuredClone(overrides);
  const merged: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype" || value === undefined) continue;
    merged[key] =
      isMergeableObject(merged[key]) && isMergeableObject(value)
        ? mergeSemanticObjects(merged[key], value)
        : structuredClone(value);
  }
  return merged;
}

/**
 * Materialized replay for one active UIMessage. It stores semantic state, not
 * encoded SSE bytes: token deltas are coalesced and mutable tool/metadata
 * updates replace their predecessors.
 */
export class ActiveStreamProjection {
  // SDK transient data stays outside UIMessage.parts. Each durable
  // Interaction supplies one replayable control event, including settlement.
  readonly #bindings = new Map<string, UIMessageChunk>();
  readonly #chunks: UIMessageChunk[] = [];
  readonly #activeDeltas = new Map<string, ActiveDelta>();
  readonly #activeToolInputs = new Map<string, ActiveToolInput>();
  readonly #latest = new Map<string, number>();
  #lastStepStart = -1;

  snapshot(): UIMessageChunk[] {
    const end = this.#chunks.findIndex((c) => c.type === "abort" || c.type === "error" || c.type === "finish");
    const snapshot = [...this.#chunks];
    snapshot.splice(end < 0 ? snapshot.length : end, 0, ...this.#bindings.values());
    return structuredClone(snapshot);
  }

  apply(chunk: UIMessageChunk): void {
    if (isDataChunk(chunk) && chunk.transient) {
      if (chunk.type === "data-interaction-binding") {
        const { sourceSessionId, interactionId, subjectRevision } = chunk.data as RuntimeInteractionPresentationBinding;
        this.#bindings.set(JSON.stringify([sourceSessionId, interactionId, subjectRevision]), structuredClone(chunk));
      }
      return;
    }

    switch (chunk.type) {
      case "start": {
        const key = `start:${chunk.messageId ?? ""}`;
        const index = this.#latest.get(key);
        if (index !== undefined && sameMessageStart(this.#chunks[index], chunk))
          this.#chunks[index] = structuredClone(chunk);
        else this.#push(chunk);
        return;
      }
      case "text-start":
      case "reasoning-start":
      case "text-end":
      case "reasoning-end":
      case "tool-input-start":
        this.#push(chunk);
        return;
      case "text-delta":
        this.#appendDelta(chunk, "text");
        return;
      case "reasoning-delta":
        this.#appendDelta(chunk, "reasoning");
        return;
      case "tool-input-delta":
        this.#appendToolInputDelta(chunk);
        return;
      case "tool-input-available":
      case "tool-input-error":
        this.#replaceToolInput(chunk);
        return;
      case "tool-output-available":
      case "tool-output-error":
      case "tool-output-denied":
        this.#replaceLatest(`tool-output:${chunk.toolCallId}`, chunk);
        return;
      case "message-metadata":
        this.#mergeMessageMetadata(chunk);
        return;
      case "reset-step": {
        if (this.#lastStepStart >= 0) {
          this.#chunks.splice(this.#lastStepStart + 1);
          this.#rebuildIndexes();
        }
        return;
      }
      case "finish":
      case "abort":
      case "error":
        this.#push(chunk);
        return;
      default:
        if (isDataChunk(chunk) && chunk.id) {
          this.#replaceLatest(dataPartKey(chunk), chunk);
          return;
        }
        this.#push(chunk);
    }
  }

  #appendDelta(
    chunk: Extract<UIMessageChunk, { type: "text-delta" | "reasoning-delta" }>,
    kind: "text" | "reasoning",
  ): void {
    const active = this.#activeDeltas.get(`${kind}:${chunk.id}`);
    if (active?.delta !== undefined) {
      const current = this.#chunks[active.delta] as typeof chunk;
      this.#chunks[active.delta] = {
        ...current,
        delta: current.delta + chunk.delta,
        ...(chunk.providerMetadata != null ? { providerMetadata: structuredClone(chunk.providerMetadata) } : {}),
      };
      return;
    }
    this.#push(chunk);
  }

  #appendToolInputDelta(chunk: Extract<UIMessageChunk, { type: "tool-input-delta" }>): void {
    const active = this.#activeToolInputs.get(chunk.toolCallId);
    if (active?.delta !== undefined) {
      const current = this.#chunks[active.delta] as Extract<UIMessageChunk, { type: "tool-input-delta" }>;
      this.#chunks[active.delta] = { ...current, inputTextDelta: current.inputTextDelta + chunk.inputTextDelta };
      return;
    }
    this.#push(chunk);
  }

  #replaceToolInput(chunk: Extract<UIMessageChunk, { type: "tool-input-available" | "tool-input-error" }>): void {
    const indices = this.#activeToolInputs.get(chunk.toolCallId)?.indices ?? [];
    const insertAt = indices[0] ?? this.#chunks.length;
    for (const index of [...indices].reverse()) this.#chunks.splice(index, 1);
    this.#chunks.splice(insertAt, 0, structuredClone(chunk));
    this.#rebuildIndexes();
  }

  #mergeMessageMetadata(chunk: Extract<UIMessageChunk, { type: "message-metadata" }>): void {
    const index = this.#latest.get("metadata");
    if (index === undefined) {
      this.#push(chunk);
      return;
    }
    const current = this.#chunks[index] as Extract<UIMessageChunk, { type: "message-metadata" }>;
    this.#chunks[index] = {
      ...structuredClone(chunk),
      messageMetadata: mergeSemanticObjects(current.messageMetadata, chunk.messageMetadata),
    } as typeof chunk;
  }

  #replaceLatest(key: string, chunk: UIMessageChunk): void {
    const index = this.#latest.get(key);
    if (index !== undefined) this.#chunks[index] = structuredClone(chunk);
    else this.#push(chunk);
  }

  #push(chunk: UIMessageChunk): void {
    const index = this.#chunks.push(structuredClone(chunk)) - 1;
    this.#indexChunk(this.#chunks[index], index);
  }

  #indexChunk(chunk: UIMessageChunk, index: number): void {
    switch (chunk.type) {
      case "start":
        this.#latest.set(`start:${chunk.messageId ?? ""}`, index);
        return;
      case "start-step":
        this.#lastStepStart = index;
        return;
      case "text-start":
      case "reasoning-start":
        this.#activeDeltas.set(`${chunk.type === "text-start" ? "text" : "reasoning"}:${chunk.id}`, { start: index });
        return;
      case "text-delta":
      case "reasoning-delta": {
        const key = `${chunk.type === "text-delta" ? "text" : "reasoning"}:${chunk.id}`;
        const active = this.#activeDeltas.get(key);
        if (active) active.delta = index;
        return;
      }
      case "text-end":
      case "reasoning-end":
        this.#activeDeltas.delete(`${chunk.type === "text-end" ? "text" : "reasoning"}:${chunk.id}`);
        return;
      case "tool-input-start":
        this.#activeToolInputs.set(chunk.toolCallId, { indices: [index] });
        return;
      case "tool-input-delta": {
        const active = this.#activeToolInputs.get(chunk.toolCallId);
        if (active) {
          active.indices.push(index);
          active.delta = index;
        }
        return;
      }
      case "tool-input-available":
      case "tool-input-error":
        this.#activeToolInputs.delete(chunk.toolCallId);
        return;
      case "tool-output-available":
      case "tool-output-error":
      case "tool-output-denied":
        this.#latest.set(`tool-output:${chunk.toolCallId}`, index);
        return;
      case "message-metadata":
        this.#latest.set("metadata", index);
        return;

      default:
        if (isDataChunk(chunk) && chunk.id) this.#latest.set(dataPartKey(chunk), index);
    }
  }

  #rebuildIndexes(): void {
    this.#activeDeltas.clear();
    this.#activeToolInputs.clear();
    this.#latest.clear();
    this.#lastStepStart = -1;
    this.#chunks.forEach((chunk, index) => this.#indexChunk(chunk, index));
  }
}
