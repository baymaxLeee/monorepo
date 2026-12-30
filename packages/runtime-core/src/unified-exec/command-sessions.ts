// One entry owns the process launch and all subsequent reads.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import type { PermissionProfile } from "../execution/policy/permissions.js";
import { HeadTailBuffer } from "../output-buffer.js";
import type { BashCommandArgs } from "../tools/execution/shell-tools.js";
import type { CommandOutputStreamMetadata, CommandResult, SandboxAttempt } from "./sandbox-attempt.js";

export interface TerminalLaunch {
  readonly callId: string;
  readonly attemptId: string;
  readonly command: BashCommandArgs;
  readonly workspaceGeneration: string;
  readonly permissionProfile: PermissionProfile;
  readonly escalated: boolean;
}

export interface RetainedOutputReference {
  /** Host-owned, model-readable path. The command sandbox must not be able to replace it. */
  path: string;
}

export interface ProcessIO {
  readonly signal: AbortSignal;
  readonly tty: boolean;
  reviewNetwork?: SandboxAttempt["reviewNetwork"];
  /** Start the first output wait only once the host has a process. */
  started(writer?: (chars: string, requestId: string) => Promise<void>): void;
  output(chunk: string, source?: CommandOutputStreamMetadata): void;
  retainOutput(reference: RetainedOutputReference): void;
}

export interface ExecCommandOutput {
  chunk_id: string;
  wall_time_seconds: number;
  exit_code?: number;
  session_id?: number;
  original_token_count: number;
  output: string;
  full_output?: RetainedOutputReference;
}

interface Entry {
  id: number;
  controller: AbortController;
  tty: boolean;
  launch: TerminalLaunch & { readonly entryId: string };
  write?: (chars: string, requestId: string) => Promise<void>;
  output: HeadTailBuffer;
  retainedOutput?: RetainedOutputReference;
  interaction: Promise<void>;
  streamed: boolean;
  result?: CommandResult;
  error?: Error;
  done: Promise<void>;
  interactions: number;
  network?: DeferredNetworkApproval;
}

/** Network approval follows the lifetime of a single process.
 * Registration lives until the process exits. Each read lends its own
 * fenced approval capability, never the permit of a previous read. */
type Review = NonNullable<SandboxAttempt["reviewNetwork"]>;
class DeferredNetworkApproval {
  readonly #closed = new AbortController();
  readonly #available = new EventTarget();
  readonly pending = new Set<Promise<unknown>>();
  #review?: Review;
  constructor(private readonly lifetime: AbortSignal) {}
  attach(review: Review | undefined) {
    this.#review = review;
    if (review) this.#available.dispatchEvent(new Event("attached"));
  }
  readonly request: Review = async (target, socket) => {
    const signal = AbortSignal.any([socket, this.lifetime, this.#closed.signal]);
    if (signal.aborted) return false;
    try {
      while (!this.#review) await once(this.#available, "attached", { signal });
      if (signal.aborted) return false;
      const review = this.#review(target, signal);
      this.pending.add(review);
      try {
        return (await review) && !signal.aborted;
      } finally {
        this.pending.delete(review);
      }
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  };
  finish() {
    this.#closed.abort();
  }
}

const MAX_BYTES = 1024 * 1024;
const MAX_PROCESSES = 64;

/** A lost transport acknowledgement is not a process exit. */
export class ProcessTerminationError extends Error {}

export class CommandSessions {
  private terminationFailure?: ProcessTerminationError;
  private closed?: Promise<void>;
  private readonly pending = new Set<Promise<void>>();
  private readonly entries = new Map<number, Entry>();

  #steering = new AbortController();

  // Wake only the current output wait. The process, stdin and review lifetime
  // remain bound to the same owner and launch permit.
  setSteeringPending(pending: boolean) {
    if (pending) this.#steering.abort();
    else if (this.#steering.signal.aborted) this.#steering = new AbortController();
  }

  private entry(id: number) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown process session ${id}`);
    return entry;
  }

  launchOf(id: number) {
    return this.entry(id).launch;
  }

  private makeRoom() {
    if (this.entries.size < MAX_PROCESSES) return;
    const candidates = [...this.entries.values()].slice(0, -8);
    const exited = candidates.filter((entry) => entry.result || entry.error);
    const victim = (exited.length ? exited : candidates).find((entry) => entry.interactions === 0);
    // Keep the cap soft while every eviction candidate has active interactions.
    if (!victim) return;
    this.entries.delete(victim.id);
    victim.controller.abort(new Error("Process evicted"));
  }

  async start(
    options: { tty: boolean; launch: TerminalLaunch; yieldMs: number; tokens: number; reviewNetwork?: Review },
    launch: (io: ProcessIO) => Promise<CommandResult>,
  ) {
    if (this.closed) throw new Error("Process store closed");
    this.makeRoom();
    let id = randomInt(1, 2 ** 31);
    while (this.entries.has(id)) id = randomInt(1, 2 ** 31);
    const entry: Entry = {
      id,
      controller: new AbortController(),
      tty: options.tty,
      launch: Object.freeze({ ...options.launch, entryId: randomUUID() }),
      output: new HeadTailBuffer(MAX_BYTES),
      interaction: Promise.resolve(),
      streamed: false,
      interactions: 0,
      done: Promise.resolve(),
    };
    if (options.reviewNetwork) entry.network = new DeferredNetworkApproval(entry.controller.signal);
    this.entries.set(id, entry);
    const started = Promise.withResolvers<void>();
    entry.done = Promise.resolve()
      .then(() => {
        entry.controller.signal.throwIfAborted();
        return launch({
          signal: entry.controller.signal,
          tty: options.tty,
          reviewNetwork: entry.network?.request,
          started: (writer) => {
            entry.write = writer;
            started.resolve();
          },
          output: (text, source) => {
            if (text || source?.truncated) {
              entry.streamed = true;
              entry.output.push(text, source);
            }
          },
          retainOutput: (reference) => {
            if (!reference.path || reference.path.includes("\0")) throw new Error("Invalid retained output path");
            if (entry.retainedOutput && entry.retainedOutput.path !== reference.path) {
              throw new Error("Process retained output path changed");
            }
            entry.retainedOutput = { path: reference.path };
          },
        });
      })
      .then((result) => {
        if (!entry.streamed) entry.output.push(result.stdout + result.stderr);
        entry.result = result;
      })
      .catch((error: unknown) => {
        if (error instanceof ProcessTerminationError) this.terminationFailure = error;
        entry.error = error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => entry.network?.finish());
    this.pending.add(entry.done);
    void entry.done.then(() => this.pending.delete(entry.done));
    return this.read(
      entry,
      "",
      "",
      Math.max(250, Math.min(30_000, options.yieldMs)),
      options.tokens,
      undefined,
      options.reviewNetwork,
      started.promise,
    );
  }

  async write(
    id: number,
    chars: string,
    requestId: string,
    yieldMs: number,
    tokens: number,
    signal?: AbortSignal,
    reviewNetwork?: Review,
  ) {
    const entry = this.entry(id);
    this.entries.delete(id);
    this.entries.set(id, entry);
    return this.read(
      entry,
      chars,
      requestId,
      chars ? Math.max(250, Math.min(yieldMs, 30_000)) : Math.max(5000, Math.min(yieldMs, 300_000)),
      tokens,
      signal,
      reviewNetwork,
    );
  }

  private async read(
    entry: Entry,
    chars: string,
    requestId: string,
    yieldMs: number,
    tokens: number,
    signal?: AbortSignal,
    reviewNetwork?: Review,
    started?: Promise<void>,
  ): Promise<{ output: ExecCommandOutput; termination?: CommandResult["termination"] }> {
    const previous = entry.interaction;
    let release!: () => void;
    entry.interaction = new Promise<void>((resolve) => {
      release = resolve;
    });
    entry.interactions++;
    const timer = new AbortController();
    let entered = false;
    try {
      await abortable(previous, signal);
      entered = true;
      signal?.throwIfAborted();
      if (this.entries.get(entry.id) !== entry) throw new Error(`Unknown process session ${entry.id}`);
      entry.network?.attach(reviewNetwork);
      if (started) await Promise.race([started, entry.done]);
      const start = performance.now();
      if (chars && !entry.result && !entry.error) {
        if (!entry.tty || !entry.write) throw new Error("Process stdin is closed");
        await entry.write(chars, requestId);
      }
      const waitSignal = signal ? AbortSignal.any([timer.signal, signal]) : timer.signal;
      const steering = this.#steering.signal;
      const outputWait = AbortSignal.any([waitSignal, steering]);
      do {
        if (!steering.aborted) {
          try {
            await Promise.race([entry.done, delay(yieldMs, undefined, { signal: outputWait })]);
          } catch (error) {
            if (!steering.aborted || waitSignal.aborted) throw error;
          }
        }
        if (!entry.network?.pending.size) break;
        await abortable(
          Promise.allSettled([...entry.network.pending]).then(() => undefined),
          waitSignal,
        );
      } while (!entry.result && !entry.error);
      signal?.throwIfAborted();
      entry.controller.signal.throwIfAborted();
      if (entry.error) {
        this.entries.delete(entry.id);
        throw entry.error;
      }
      const { output, originalTokens, truncated } = entry.output.drain(tokens);
      const terminal = entry.result?.termination;
      if (terminal) this.entries.delete(entry.id);
      return {
        output: {
          chunk_id: randomBytes(3).toString("hex"),
          wall_time_seconds: (performance.now() - start) / 1000,
          ...(terminal?.type === "exit" ? { exit_code: terminal.exitCode } : {}),
          ...(!terminal ? { session_id: entry.id } : {}),
          original_token_count: originalTokens,
          output,
          ...(truncated && entry.retainedOutput ? { full_output: entry.retainedOutput } : {}),
        },
        termination: terminal,
      };
    } finally {
      entry.interactions--;
      if (entered) {
        entry.network?.attach(undefined);
        release();
      } else void previous.then(release, release);
      timer.abort();
    }
  }

  close() {
    if (this.closed) return this.closed;
    this.closed = Promise.all(this.pending).then(() => undefined);
    this.abortEntries();
    return this.closed;
  }

  async revoke() {
    const drained = Promise.all(this.pending);
    this.abortEntries();
    await drained;
    if (this.terminationFailure) throw this.terminationFailure;
  }

  private abortEntries() {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) entry.controller.abort(new Error("Process store closed"));
  }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
