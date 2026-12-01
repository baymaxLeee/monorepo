import {
  convertToModelMessages,
  type Experimental_SteeringMessageUIPart,
  experimental_createSteering,
  type Experimental_SteeringNotDeliveredReason,
  type Experimental_SteeringOutcome,
  type UserModelMessage,
} from "ai";

export type RuntimeInputMode = "follow-up" | "next-turn";

/** Persistence owned by the logical Turn. A step-end take also pauses admission
 * atomically until the SDK begins another step or the host finalizes this attempt. */
export interface RuntimeTurnInputStore {
  take(boundary: "start" | "step-end"): readonly RuntimeQueuedInput[] | Promise<readonly RuntimeQueuedInput[]>;
  open(): void | Promise<void>;
  settle(receipt: Experimental_SteeringOutcome): void | Promise<void>;
}

export interface RuntimeQueuedInput {
  id: string;
  parts: Experimental_SteeringMessageUIPart["parts"];
  mode: RuntimeInputMode;
}

export interface RuntimeInputQueue {
  submit(
    content: UserModelMessage["content"],
    options: { id: string; mode: RuntimeInputMode },
  ): Promise<Experimental_SteeringOutcome>;
}

/**
 * Create one runtime-owned input queue for one ToolLoopAgent invocation.
 * `follow-up` updates the active turn at the next safe model boundary;
 * `next-turn` waits for the active task's final answer. Explicit interruption
 * remains a separate host action and never hides behind input admission.
 */
export function createRuntimeInputQueue() {
  const steering = experimental_createSteering();
  const outcomes = new Map<string, Promise<Experimental_SteeringOutcome>>();
  const pending = new Map<string, (reason: Experimental_SteeringNotDeliveredReason) => void>();
  let closed: Experimental_SteeringNotDeliveredReason | undefined;
  const submit: RuntimeInputQueue["submit"] = (content, { id, mode }) => {
    const existing = outcomes.get(id);
    if (existing) return existing;
    const message = { role: "user", content } satisfies UserModelMessage;
    const outcome = new Promise<Experimental_SteeringOutcome>((resolve) => {
      const rejectDelivery = (reason: Experimental_SteeringNotDeliveredReason) =>
        resolve({ type: "not-delivered", reason, message, id });
      if (closed) {
        rejectDelivery(closed);
        return;
      }
      pending.set(id, rejectDelivery);
      const delivery = mode === "next-turn" ? steering.queue(message, { id }) : steering.steer(message, { id });
      void delivery.then((result) => {
        pending.delete(id);
        resolve(result);
      });
    });
    outcomes.set(id, outcome);
    return outcome;
  };
  return {
    steering,
    submit,
    close(reason: Experimental_SteeringNotDeliveredReason) {
      closed ??= reason;
      for (const settle of pending.values()) settle(closed);
      pending.clear();
    },
  };
}

export type RuntimeInputOutcome = Experimental_SteeringOutcome;
export type RuntimeInputNotDeliveredReason = Experimental_SteeringNotDeliveredReason;

/** Bridge one SDK invocation to the logical Turn's durable inbox. SDK delivery
 * promises may span multiple steps (queue mode), so only disposal awaits them. */
export function bindTurnInputs(store: RuntimeTurnInputStore, fail: (error: unknown) => void) {
  const queue = createRuntimeInputQueue();
  const receipts = new Set<Promise<void>>();
  let sealed = false;
  let failure: { error: unknown } | undefined;
  function failed(error: unknown) {
    failure ??= { error };
    fail(error);
  }
  return {
    steering: queue.steering,
    async take(boundary: "start" | "step-end") {
      try {
        const inputs = await store.take(boundary);
        sealed = boundary === "step-end";
        for (const input of inputs) {
          const [message] = await convertToModelMessages([{ role: "user", parts: input.parts }]);
          if (message?.role !== "user") throw new Error("turn input requires a user message");
          const receipt = queue
            .submit(message.content, input)
            .then((outcome) => store.settle(outcome))
            .catch(failed)
            .finally(() => receipts.delete(receipt));
          receipts.add(receipt);
        }
      } catch (error) {
        // The SDK treats onStepEnd as an observer and swallows callback errors.
        failed(error);
        throw error;
      }
    },
    async open() {
      if (!sealed) return;
      await store.open();
      sealed = false;
    },
    async close(reason: Experimental_SteeringNotDeliveredReason) {
      queue.close(reason);
      await Promise.all(receipts);
      if (failure) throw failure.error;
    },
  };
}
