import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CommandSessions } from "./command-sessions.js";
import type { SandboxAttempt } from "./sandbox-attempt.js";

const launch = {
  callId: "call",
  attemptId: "attempt",
  command: { command: "test" },
  workspaceGeneration: "workspace",
  permissionProfile: { type: "disabled" as const },

  escalated: false,
};

test("a slow failed launch never publishes a running session", async () => {
  const sessions = new CommandSessions();
  try {
    await assert.rejects(
      sessions.start({ tty: false, launch, yieldMs: 250, tokens: 100 }, async () => {
        await delay(300);
        throw new Error("launch failed");
      }),
      /launch failed/,
    );
  } finally {
    await sessions.close();
  }
});

test("yield, interactive input and incremental output share one process until exit", async () => {
  const sessions = new CommandSessions();
  const first = await sessions.start({ tty: true, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.output("ready");
    const input = await new Promise<string>((resolve) => {
      io.started(async (chars) => resolve(chars));
    });
    io.output(input);
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 0 } };
  });
  assert.equal(first.output.output, "ready");
  const id = first.output.session_id!;
  assert.equal(sessions.launchOf(id).attemptId, launch.attemptId);
  const end = await sessions.write(id, "answer", "write-once", 250, 100);
  assert.equal(end.output.output, "answer");
  assert.equal(end.output.exit_code, 0);
  await assert.rejects(sessions.write(id, "", "poll", 10, 100), /Unknown process/);
});

test("cancelled input after remote exit preserves the final drain and skips stale stdin", async () => {
  const sessions = new CommandSessions();
  let finish!: () => void;
  const exit = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let writes = 0;
  const first = await sessions.start({ tty: true, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.started(async () => {
      writes++;
    });
    await exit;
    io.output("final");
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 17 } };
  });
  const id = first.output.session_id!;
  finish();
  await delay(0);
  await assert.rejects(sessions.write(id, "x", "cancelled", 1, 100, AbortSignal.abort()), { name: "AbortError" });
  const last = await sessions.write(id, "late", "last", 1, 100);
  assert.equal(last.output.output, "final");
  assert.equal(last.output.exit_code, 17);
  assert.equal(writes, 0);
  await assert.rejects(sessions.write(id, "", "poll", 1, 100), /Unknown process/);
});

test("closing a store terminates its running process and revokes the handle", async () => {
  const sessions = new CommandSessions();
  let stopped = false;
  const first = await sessions.start({ tty: false, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.started();
    await new Promise<void>((resolve) => {
      io.signal.addEventListener(
        "abort",
        () => {
          stopped = true;
          resolve();
        },
        { once: true },
      );
    });
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
  });
  await assert.rejects(sessions.write(first.output.session_id!, "x", "write", 1, 1), /stdin is closed/);
  sessions.close();
  assert.equal(stopped, true);
  await assert.rejects(sessions.write(first.output.session_id!, "", "poll", 1, 1), /Unknown process/);
});

test("concurrent terminal writes acquire the original process in FIFO order", async () => {
  const sessions = new CommandSessions();
  const received: string[] = [];
  const first = await sessions.start({ tty: true, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    await new Promise<void>((resolve) => {
      io.started(async (text) => {
        received.push(text);
        io.output(text);
        if (received.length === 2) resolve();
      });
    });
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 0 } };
  });
  const id = first.output.session_id!;
  const [one, two] = await Promise.all([
    sessions.write(id, "first", "one", 1, 10),
    sessions.write(id, "last", "two", 1, 10),
  ]);
  assert.deepEqual(received, ["first", "last"]);
  assert.equal(one.output.output, "first");
  assert.equal(two.output.output, "last");
  assert.equal(two.output.exit_code, 0);
});

test("a long retained-process poll stops immediately when its Call is cancelled", async () => {
  const sessions = new CommandSessions();
  const first = await sessions.start({ tty: false, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.started();
    await new Promise<void>((resolve) => {
      io.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
  });
  const controller = new AbortController();
  const pending = sessions.write(first.output.session_id!, "", "poll", 300_000, 100, controller.signal);
  controller.abort(new Error("stop-now"));
  await assert.rejects(pending, /stop-now/);
  await sessions.close();
});

test("a cancelled queued interaction cannot poison later terminal input", async () => {
  const sessions = new CommandSessions();
  let releaseFirst!: () => void;
  const first = await sessions.start({ tty: true, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.started(async (text) => {
      if (text === "first")
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      io.output(text);
    });
    await new Promise<void>((resolve) => {
      io.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
  });
  const id = first.output.session_id!;
  const active = sessions.write(id, "first", "first", 1, 10);
  await delay(10);
  const controller = new AbortController();
  const cancelled = sessions.write(id, "second", "second", 1, 10, controller.signal);
  controller.abort(new Error("cancel-queued"));
  await assert.rejects(cancelled, /cancel-queued/);
  const later = sessions.write(id, "third", "third", 1, 10);
  assert.equal(await Promise.race([later.then(() => "completed"), delay(50).then(() => "blocked")]), "blocked");
  releaseFirst();
  await active;
  assert.equal(await Promise.race([later.then(() => "completed"), delay(600).then(() => "blocked")]), "completed");
  await sessions.close();
});

test("truncated command output retains the start and end across a hard buffer limit", async () => {
  const sessions = new CommandSessions();
  const text = "HEAD" + "😀".repeat(300_000) + "TAIL";
  const first = await sessions.start({ tty: false, launch, yieldMs: 1, tokens: 4 }, async (io) => {
    io.retainOutput({ path: "/host-private/complete.log" });
    io.output(text);
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 0 } };
  });
  assert.equal(first.output.original_token_count, Buffer.byteLength(text) / 4);
  assert.match(first.output.output, /HEAD😀….* tokens truncated…😀TAIL/u);
  assert.doesNotMatch(first.output.output, /�/);
  assert.deepEqual(first.output.full_output, { path: "/host-private/complete.log" });
});

test("a host-private full output reference is hidden when the returned output was not truncated", async () => {
  const sessions = new CommandSessions();
  const result = await sessions.start({ tty: false, launch, yieldMs: 1, tokens: 100 }, async (io) => {
    io.retainOutput({ path: "/host-private/complete.log" });
    io.output("complete");
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 0 } };
  });

  assert.equal(result.output.output, "complete");
  assert.equal(result.output.full_output, undefined);
});

test("closing a store invalidates unlaunched and future commands and waits for native cleanup", async () => {
  const sessions = new CommandSessions();
  let launches = 0;
  const run = async () => {
    launches++;
    return { stdout: "", stderr: "", termination: { type: "exit" as const, exitCode: 0 } };
  };
  const options = { tty: false, launch, yieldMs: 1, tokens: 1 };
  const pending = sessions.start(options, run);
  const closed = sessions.close();
  await assert.rejects(pending);
  await closed;
  await assert.rejects(sessions.start(options, run), /closed/);
  assert.equal(launches, 0);
});

test("a socket between reads waits for a live terminal owner and cannot outlast the entry", async () => {
  const sessions = new CommandSessions();
  let review!: NonNullable<SandboxAttempt["reviewNetwork"]>;
  let finish!: () => void;
  const exit = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const endpoint = { protocol: "https" as const, host: "example.com", port: 443, environmentId: "test" };
  const signal = new AbortController().signal;
  const first = await sessions.start(
    { launch, tty: true, tokens: 100, yieldMs: 1, reviewNetwork: async () => assert.fail("previous owner") },
    async (io) => {
      review = io.reviewNetwork!;
      io.started(async () => {});
      await exit;
      return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 0 } };
    },
  );
  const cancelled = new AbortController();
  const abandoned = review(endpoint, cancelled.signal);
  cancelled.abort();
  assert.equal(await abandoned, false);
  const pending = review(endpoint, signal);
  const next = sessions.write(first.output.session_id!, "input", "next", 1, 100, signal, async () => true);
  try {
    assert.equal(await pending, true);
  } finally {
    finish();
    await next;
    await sessions.close();
  }
  assert.equal(await review(endpoint, signal), false);
});
