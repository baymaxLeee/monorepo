import { isTurnFollowUp } from "#protocol/session-projection/selectors.js";

import type { RuntimeModelRunResult } from "../execution.js";
import type { StoredRuntimeSession } from "../journal-session.js";
import type { SessionProgramScope } from "./ports.js";

export class GenerationSteered extends Error {}

/** The journal owns the input. The abort controller only interrupts a still-replaceable transport. */
export async function sampleWithSteering(
  session: StoredRuntimeSession,
  scope: SessionProgramScope,
  turnId: string,
  sample: (signal: AbortSignal, onOutput: () => void) => Promise<RuntimeModelRunResult>,
): Promise<RuntimeModelRunResult | undefined> {
  // Eve carries visible assistant output across every sample of the same Turn.
  const outputStarted = Object.values(scope.view.contentParts).some((part) => {
    const owner = part.modelRunId && scope.view.modelRuns[part.modelRunId]?.owner;
    const partTurnId = owner && "turnId" in owner ? owner.turnId : part.turnId;
    return (
      partTurnId === turnId &&
      (part.kind === "result" || (part.kind === "text" && typeof part.value === "string" && part.value.length > 0))
    );
  });
  if (outputStarted) {
    const signal = scope.signal ?? new AbortController().signal;
    return sample(signal, () => signal.throwIfAborted());
  }
  const watching = new AbortController();
  const generation = new AbortController();
  const signal = scope.signal ? AbortSignal.any([scope.signal, generation.signal]) : generation.signal;
  const steered = new GenerationSteered("Model generation superseded by a follow-up");
  const interrupt = () => {
    if (!watching.signal.aborted) generation.abort(steered);
  };
  const observer = session
    .observeJournal(scope.view.position, watching.signal, (line) => {
      if (line.facts.some((f) => f.type === "delivery.admitted" && isTurnFollowUp(f.data.source, turnId))) interrupt();
    })
    .catch((error: unknown) => generation.abort(error));
  try {
    // An input may have arrived during context preparation, before the local observer was attached.
    const { view } = await session.load();
    if (Object.values(view.deliveries).some((d) => d.status === "admitted" && isTurnFollowUp(d.source, turnId)))
      interrupt();
    signal.throwIfAborted();
    const result = await sample(signal, () => {
      signal.throwIfAborted();
      watching.abort();
    });
    signal.throwIfAborted();
    return result;
  } catch (error) {
    scope.signal?.throwIfAborted();
    if (generation.signal.reason !== steered) throw error;
    return undefined;
  } finally {
    watching.abort();
    await observer;
  }
}
