import type { UIMessageChunk } from "ai";

import { GenerationSteered } from "../../../harness/generation-steering.js";
import { interruptStreamOnFailure } from "./interruptible-stream.js";

export type ModelFileChunk = Extract<UIMessageChunk, { type: "file" | "reasoning-file" }>;
export type PublishModelFile = (file: ModelFileChunk, index: number, signal: AbortSignal) => Promise<ModelFileChunk>;

function assertWireSafeChunk(chunk: UIMessageChunk): void {
  try {
    structuredClone(chunk);
    JSON.stringify(chunk);
  } catch (cause) {
    throw new TypeError(`UI message chunk ${chunk.type} is not wire-safe`, { cause });
  }
}

/** Stream provisional model content until the journal owns the accepted Call. */
export class ModelRunPreview {
  private readonly inputStarted = new Set<string>();
  private readonly reasoning = new Map<string, string>();
  private readonly files: Array<Extract<UIMessageChunk, { type: "file" | "reasoning-file" }>> = [];

  constructor(
    private readonly modelRunId: string,
    private readonly emit: (chunk: UIMessageChunk) => void,
    private readonly onOutput?: (chunk: UIMessageChunk) => void,
  ) {}

  async publish(stream: AsyncIterable<UIMessageChunk>, signal: AbortSignal, publishFile?: PublishModelFile) {
    let stepStarted = false;
    try {
      for await (const chunk of interruptStreamOnFailure(stream, signal)) {
        signal.throwIfAborted();
        if (chunk.type === "start-step") stepStarted = true;
        const next =
          publishFile && (chunk.type === "file" || chunk.type === "reasoning-file")
            ? await publishFile(chunk, this.files.length, signal)
            : chunk;
        signal.throwIfAborted();
        this.write(next);
      }
    } finally {
      if (stepStarted && signal.reason instanceof GenerationSteered) this.emit({ type: "reset-step" });
    }
  }

  private write(chunk: UIMessageChunk) {
    // The Turn writer owns the only envelope. A retriable model failure
    // cannot terminate a live Chat or leak a raw provider error to the wire.
    if (chunk.type === "error" || chunk.type === "abort" || chunk.type === "finish" || chunk.type === "start") return;
    assertWireSafeChunk(chunk);
    if (
      (chunk.type === "text-delta" && chunk.delta.length > 0) ||
      chunk.type.startsWith("tool-") ||
      chunk.type === "file" ||
      chunk.type === "source-url" ||
      chunk.type === "source-document"
    )
      this.onOutput?.(chunk);
    if (chunk.type === "reset-step") {
      this.inputStarted.clear();
      this.reasoning.clear();
      this.files.length = 0;
    }
    if (chunk.type === "tool-input-start") {
      this.inputStarted.add(chunk.toolCallId);
      this.emit({ ...chunk, dynamic: false });
      return;
    }
    if (
      (chunk.type === "tool-input-available" || chunk.type === "tool-input-error") &&
      !this.inputStarted.has(chunk.toolCallId)
    ) {
      this.inputStarted.add(chunk.toolCallId);
      this.emit({
        type: "tool-input-start",
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        providerExecuted: chunk.providerExecuted,
      });
      return;
    }
    if (chunk.type === "file" || chunk.type === "reasoning-file") this.files.push(chunk);
    if (chunk.type === "reasoning-start")
      this.reasoning.set(chunk.id, `${this.modelRunId}:reasoning:${this.reasoning.size}`);
    if (chunk.type === "reasoning-start" || chunk.type === "reasoning-delta" || chunk.type === "reasoning-end") {
      const id = this.reasoning.get(chunk.id);
      if (!id) throw new Error("Reasoning delta has no introduction in this ModelRun");
      this.emit({ ...chunk, id });
    } else if (!chunk.type.startsWith("tool-") || chunk.type === "tool-input-delta") this.emit(chunk);
  }

  reasoningIds() {
    return [...this.reasoning.values()];
  }

  file(index: number) {
    const file = this.files[index];
    if (!file) throw new Error("Model file has no published resource");
    return file;
  }
}
