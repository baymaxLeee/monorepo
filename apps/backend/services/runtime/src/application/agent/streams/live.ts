import { getDefaultHighWaterMark } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { ActiveStreamProjection } from "@repo/runtime-core";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";

import type { TurnHost } from "../runs/turn-host.js";

export class ActiveRunStream {
  readonly #projection = new ActiveStreamProjection();
  readonly #subscribers = new Set<ReadableStreamDefaultController<UIMessageChunk>>();
  #closed = false;

  constructor(
    readonly sessionId: string,
    readonly runId: string,
    readonly attemptEpoch: bigint,
    private readonly logger?: TurnHost["logger"],
  ) {}

  publish(chunk: UIMessageChunk): void {
    if (this.#closed) return;
    this.#projection.apply(chunk);
    for (const subscriber of this.#subscribers) {
      if ((subscriber.desiredSize ?? 0) > 0) subscriber.enqueue(chunk);
      else {
        this.#subscribers.delete(subscriber);
        this.logger?.warn(
          { runId: this.runId, attemptEpoch: this.attemptEpoch.toString() },
          "Disconnecting stalled UI stream subscriber",
        );
        subscriber.error(new Error("Stream reader fell behind; reconnect to resume."));
      }
    }
  }

  subscribe(): ReadableStream<UIMessageChunk> {
    // Register the live reader in the same synchronous turn as the snapshot.
    // A tail can start mid-step, so only the complete Run projection may fold events.
    const replay = this.#projection.snapshot();
    let index = 0;
    let subscription: ReadableStreamDefaultController<UIMessageChunk>;
    const tail = new ReadableStream<UIMessageChunk>(
      {
        start: (controller) => {
          subscription = controller;
          if (this.#closed) controller.close();
          else this.#subscribers.add(controller);
        },
        cancel: () => {
          this.#subscribers.delete(subscription);
        },
      },
      { highWaterMark: getDefaultHighWaterMark(true) },
    ).getReader();
    return new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        if (index < replay.length) {
          controller.enqueue(replay[index++]);
          if (index === replay.length) replay.length = 0;
          return;
        }
        const next = await tail.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: (reason) => tail.cancel(reason),
    });
  }

  async consume(
    stream: ReadableStream<UIMessageChunk>,
    onFailure?: (error: unknown) => void | Promise<void>,
  ): Promise<void> {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Journal replay can produce an entire Turn in microtasks. Let HTTP
        // writers handle drain before treating a full live queue as stalled.
        for (const subscriber of this.#subscribers) {
          if (subscriber.desiredSize === 0) {
            await setImmediate();
            break;
          }
        }
        this.publish(value);
      }
      this.close();
    } catch (error) {
      this.publish({ type: "error", errorText: "模型调用失败，请稍后重试。" });
      this.close();
      let failure = error;
      try {
        await onFailure?.(error);
      } catch (finalizeError) {
        failure = new AggregateError([error, finalizeError], "stream projection and failure finalization failed", {
          cause: error,
        });
      }
      try {
        await reader.cancel(failure);
      } catch (cancelError) {
        failure = new AggregateError([failure, cancelError], "stream projection failure cleanup failed", {
          cause: failure,
        });
      }
      throw failure;
    } finally {
      reader.releaseLock();
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const subscriber of this.#subscribers) subscriber.close();
    this.#subscribers.clear();
  }
}

const activeBySession = new Map<string, ActiveRunStream>();

export function registerActiveRunStream(
  sessionId: string,
  runId: string,
  attemptEpoch: bigint,
  logger?: TurnHost["logger"],
): ActiveRunStream {
  const previous = activeBySession.get(sessionId);
  if (previous && (previous.runId !== runId || previous.attemptEpoch !== attemptEpoch)) previous.close();
  if (previous?.runId === runId && previous.attemptEpoch === attemptEpoch) return previous;
  const stream = new ActiveRunStream(sessionId, runId, attemptEpoch, logger);
  activeBySession.set(sessionId, stream);
  return stream;
}

export function releaseActiveRunStream(stream: ActiveRunStream): void {
  stream.close();
  if (activeBySession.get(stream.sessionId) === stream) activeBySession.delete(stream.sessionId);
}

export function resumeActiveRunStream(sessionId: string, runId: string, attemptEpoch: bigint): Response | null {
  const stream = activeBySession.get(sessionId);
  if (!stream || stream.runId !== runId || stream.attemptEpoch !== attemptEpoch) return null;
  return activeRunStreamResponse(stream);
}

export function activeRunStreamResponse(stream: ActiveRunStream): Response {
  return createUIMessageStreamResponse({
    stream: stream.subscribe(),
    headers: { "x-agent-run-id": stream.runId, "x-agent-attempt-epoch": stream.attemptEpoch.toString() },
  });
}

export function duplicateActiveRunResponse(
  sessionId: string,
  runId: string,
  attemptEpoch: bigint,
  hasPageTools: boolean,
): Response {
  // A second POST may be consumed by another renderer. GET subscribers can
  // display the same buffered calls without becoming their executor.
  if (hasPageTools)
    return detachedActiveRunResponse(runId, 409, attemptEpoch, "Reconnect to observe the active page-tool Turn.");
  return resumeActiveRunStream(sessionId, runId, attemptEpoch) ?? detachedActiveRunResponse(runId, 409, attemptEpoch);
}

export function detachedActiveRunResponse(
  runId: string,
  status: 204 | 409,
  attemptEpoch?: bigint,
  message = "The logical Turn is active but its live stream is not on this process.",
): Response {
  const headers = new Headers({ "x-agent-run-id": runId, "x-agent-run-state": "active-detached" });
  if (attemptEpoch !== undefined) headers.set("x-agent-attempt-epoch", attemptEpoch.toString());
  if (status === 204) return new Response(null, { status, headers });
  return Response.json({ code: "active_run_detached", message }, { status, headers });
}
