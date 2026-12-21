import { spawn } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const local = "http://localhost:3000";
const target = process.argv[2] ?? "";
const env = { ...process.env };
if (target === "vps") delete env.COMER_PLATFORM_URL;
else if (target === "dev") env.COMER_PLATFORM_URL = local;
else if (target === "") env.COMER_PLATFORM_URL ??= local;
else {
  console.error("Usage: just app [dev|vps]");
  process.exit(2);
}

const lifetime = new AbortController();
const { signal } = lifetime;
// Each launcher owns a process group. An existing dev stack never joins either group.
const children = [];

function stop(code) {
  if (signal.aborted) return;
  process.exitCode = code;
  lifetime.abort();
  for (const child of children) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      // Overmind needs a terminal interrupt to close tmux and remove its socket.
      process.kill(-child.pid, "SIGINT");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(name, () => stop(128 + constants.signals[name]));
}

function start(command, args, options) {
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "inherit", "inherit"], ...options });
  children.push(child);
  child.once("error", (error) => {
    console.error(error.message);
    stop(1);
  });
  child.once("exit", (code, reason) => {
    const result = code ?? 128 + constants.signals[reason];
    stop(command === "just" && result === 0 ? 1 : result);
  });
}

async function ready(url) {
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    });
    const body = await response.text();
    return response.ok && (url !== local || body.includes("<title>Comer</title>"));
  } catch {
    return false;
  }
}

async function ensureDev() {
  const urls = [local, "http://localhost:8000/readyz", "http://localhost:8002/readyz", "http://localhost:8017/readyz"];
  const deadline = Date.now() + 120_000;
  let checks = await Promise.all(urls.map(ready));
  if (signal.aborted) return;
  if (!checks.some(Boolean)) {
    console.error("Starting just dev…");
    start("just", ["dev"]);
  } else {
    console.error("Reusing the existing dev stack.");
  }
  while (!signal.aborted && !checks.every(Boolean)) {
    if (Date.now() >= deadline) {
      console.error("Dev startup timed out:", urls.filter((_, i) => !checks[i]).join(", "));
      stop(1);
      return;
    }
    await sleep(500);
    if (!signal.aborted) checks = await Promise.all(urls.map(ready));
  }
}

if (env.COMER_PLATFORM_URL === local) await ensureDev();
if (!signal.aborted) start("pnpm", ["--dir", "apps/desktop", "launch"], { env });
