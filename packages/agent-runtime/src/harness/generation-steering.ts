import type { UIMessageChunk } from "ai";

import { awaitingProvider } from "#kernel/projection.js";
import { isTurnFollowUp } from "#protocol/session-projection/selectors.js";

import type { StoredRuntimeSession } from "../execution/session/session.js";
import type { SessionProgramScope } from "../execution/session/turn-step-types.js";
import type { RuntimeModelRunResult } from "./session-machine/runs.js";

export class GenerationSteered extends Error {
  constructor() {
    super("Model generation superseded by steering.");
    this.name = "GenerationSteered";
  }
}

/** The journal owns steering input;
 * this object owns only whether the current provider attempt is still safe to
 * replace. */
export class GenerationSteering {
  private readonly controller = new AbortController();
  private active = false;
  private callInputStarted = false;
  private readonly steeringSignal: AbortSignal;
  readonly signal: AbortSignal;
  outputStarted: boolean;
  acceptedAttemptOutput = false;

  constructor(input: { abortSignal?: AbortSignal; steeringSignal: AbortSignal; outputStarted?: boolean }) {
    this.steeringSignal = input.steeringSignal;
    this.outputStarted = input.outputStarted === true;
    this.signal = input.abortSignal
      ? AbortSignal.any([input.abortSignal, this.controller.signal])
      : this.controller.signal;
    this.steeringSignal.addEventListener("abort", this.onSteering);
  }

  get interrupted(): boolean {
    return this.controller.signal.aborted;
  }

  begin(): void {
    this.active = true;
    this.callInputStarted = false;
    this.onSteering();
    this.check();
  }

  discardAttempt(): void {
    this.callInputStarted = false;
    this.onSteering();
    this.check();
  }

  end(): void {
    this.active = false;
  }

  beforeChunk(chunk: UIMessageChunk): void {
    if (!this.active) return;
    this.check();
    if (chunk.type === "reset-step") {
      this.discardAttempt();
      return;
    }
    if (
      chunk.type === "tool-input-start" ||
      chunk.type === "tool-input-delta" ||
      chunk.type === "tool-input-available"
    ) {
      this.acceptedAttemptOutput = true;
      this.callInputStarted = true;
      return;
    }
    if (
      (chunk.type === "text-delta" && chunk.delta.length > 0) ||
      chunk.type.startsWith("tool-") ||
      chunk.type === "file" ||
      chunk.type === "source-url" ||
      chunk.type === "source-document"
    ) {
      this.acceptedAttemptOutput = true;
      this.outputStarted = true;
    }
  }

  check(): void {
    if (this.interrupted) throw this.controller.signal.reason;
  }

  dispose(): void {
    this.steeringSignal.removeEventListener("abort", this.onSteering);
  }

  private readonly onSteering = (): void => {
    if (this.active && !this.outputStarted && !this.callInputStarted && this.steeringSignal.aborted) {
      this.controller.abort(this.steeringSignal.reason ?? new GenerationSteered());
    }
  };
}

export async function sampleWithSteering(
  session: StoredRuntimeSession,
  scope: SessionProgramScope,
  turnId: string,
  modelRunId: string,
  sample: (signal: AbortSignal, onChunk: (chunk: UIMessageChunk) => void) => Promise<RuntimeModelRunResult>,
  onAcceptedOutput?: () => void,
): Promise<RuntimeModelRunResult | undefined> {
  const canSteer = !awaitingProvider(scope.view, turnId);
  const outputStarted = Object.values(scope.view.contentParts).some((part) => {
    return (
      part.modelRunId === modelRunId &&
      (part.kind === "result" || (part.kind === "text" && typeof part.value === "string" && part.value.length > 0))
    );
  });
  const watching = new AbortController();
  const steering = new AbortController();
  const generation = new GenerationSteering({
    abortSignal: scope.signal,
    steeringSignal: steering.signal,
    outputStarted,
  });
  const interrupt = () => steering.abort(new GenerationSteered());
  const observer = !canSteer
    ? undefined
    : session
        .observeJournal(scope.view.position, watching.signal, (line) => {
          if (
            line.facts.some((fact) => fact.type === "delivery.admitted" && isTurnFollowUp(fact.data.source, turnId))
          ) {
            interrupt();
          }
        })
        .catch((error: unknown) => {
          if (!watching.signal.aborted) steering.abort(error);
        });
  try {
    generation.begin();
    if (
      canSteer &&
      Object.values((await session.load()).view.deliveries).some(
        (delivery) => delivery.status === "admitted" && isTurnFollowUp(delivery.source, turnId),
      )
    ) {
      interrupt();
    }
    generation.check();
    const result = await sample(generation.signal, (chunk) => {
      generation.beforeChunk(chunk);
      if (generation.acceptedAttemptOutput) onAcceptedOutput?.();
      if (generation.outputStarted) watching.abort();
    });
    generation.check();
    return result;
  } catch (error) {
    scope.signal?.throwIfAborted();
    if (!(generation.signal.reason instanceof GenerationSteered)) throw error;
    return undefined;
  } finally {
    generation.end();
    generation.dispose();
    watching.abort();
    await observer;
  }
}
