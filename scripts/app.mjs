#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const LOCAL_URL = "http://localhost:3000/";
const VPS_URL = "http://124.222.245.5:8080/";
const mode = process.argv[2] ?? "local";

if (process.argv.length > 3 || !["local", "vps"].includes(mode)) {
  console.error("Usage: just app [local|vps]");
  process.exit(2);
}

const url = mode === "local" ? LOCAL_URL : (process.env.DESKTOP_PLATFORM_URL ?? VPS_URL);
let parsed;
try {
  parsed = new URL(url);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  )
    throw new Error("expected a Platform root URL without credentials, query, or fragment");
} catch (error) {
  console.error(`Invalid Platform URL: ${error.message}`);
  process.exit(2);
}

let stack;
let stackDone;
let desktop;
let desktopDone;
let stopping = false;
let stopPromise;
const overmindSocket = resolve(".overmind.sock");
let ownsOvermindSocket = false;

function signalGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

async function waitFor(promise, milliseconds) {
  const timeout = Symbol("timeout");
  return (await Promise.race([promise, delay(milliseconds).then(() => timeout)])) !== timeout;
}

async function stopOwnedOvermind() {
  if (!ownsOvermindSocket || !existsSync(overmindSocket)) return;
  const quit = spawn("overmind", ["quit", "-s", overmindSocket], { stdio: "ignore" });
  const quitDone = completion(quit);
  if (!(await waitFor(quitDone, 5_000))) {
    quit.kill("SIGKILL");
    await quitDone;
  }
}

async function prepareOvermindSocket() {
  if (!existsSync(overmindSocket)) return;
  const status = spawn("overmind", ["status", "-s", overmindSocket], { stdio: "ignore" });
  const result = await completion(status);
  if (!result.error && result.code === 0) {
    throw new Error(`An Overmind dev stack is already running at ${overmindSocket}`);
  }
  rmSync(overmindSocket, { force: true });
}

async function stopGroup(child, done) {
  if (!child?.pid || !done) return;
  signalGroup(child, "SIGTERM");
  if (!(await waitFor(done, 5_000))) {
    signalGroup(child, "SIGKILL");
    await done;
  }
}

async function stopStack() {
  if (!stack?.pid || !stackDone) return;

  // Overmind documents `quit` as equivalent to SIGINT. Let the foreground
  // client own its normal shutdown so it can stop tmux and its Procfile
  // children in order. The socket command is only a bounded recovery path for
  // a client that exits or hangs without removing its server.
  signalGroup(stack, "SIGINT");
  const clientStopped = await waitFor(stackDone, 2_000);
  await stopOwnedOvermind();
  if (!clientStopped && !(await waitFor(stackDone, 1_000))) await stopGroup(stack, stackDone);
}

async function stopAll() {
  stopping = true;
  try {
    await Promise.all([stopGroup(desktop, desktopDone), stopStack()]);
  } finally {
    if (ownsOvermindSocket) rmSync(overmindSocket, { force: true });
  }
}

function stop() {
  stopPromise ??= stopAll();
  return stopPromise;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void stop();
  });
}

function completion(child) {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: 1, error }));
    child.once("exit", (code, signal) =>
      resolve({ code: code ?? (signal ? 128 + (signal === "SIGINT" ? 2 : 15) : 1) }),
    );
  });
}

async function ready() {
  const deadline = Date.now() + 120_000;
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(LOCAL_URL, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      /* The dev stack is still starting. */
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
  }
  throw new Error(stopping ? "App startup interrupted" : "Platform did not become ready within 120 seconds");
}

try {
  if (mode === "local") {
    await prepareOvermindSocket();
    ownsOvermindSocket = true;
    console.log("→ Starting local Web stack");
    stack = spawn("just", ["dev"], { stdio: "inherit", detached: true });
    stackDone = completion(stack);
    await Promise.race([
      ready(),
      stackDone.then(({ code, error }) => {
        throw error ?? new Error(`just dev exited with status ${code}`);
      }),
    ]);
    if (stopping) throw new Error("App startup interrupted");
  }

  console.log(`→ Starting Electron with ${url}`);
  const args = ["--dir", "apps/frontend/apps/desktop", "launch", `--platform-url=${url}`];
  if (mode === "vps" && parsed.protocol === "http:") args.push("--allow-http");
  desktop = spawn("pnpm", args, { stdio: "inherit", detached: true });
  desktopDone = completion(desktop);
  const result = await Promise.race([
    desktopDone,
    ...(stackDone
      ? [
          stackDone.then(({ code, error }) => {
            throw error ?? new Error(`just dev exited with status ${code}`);
          }),
        ]
      : []),
  ]);
  if (result.error) throw result.error;
  process.exitCode = stopping ? 130 : result.code;
} catch (error) {
  if (!stopping) console.error(`✗ ${error.message}`);
  process.exitCode = stopping ? 130 : 1;
} finally {
  await stop();
}
