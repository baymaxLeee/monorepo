import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { createInterface } from "node:readline";

const commands = new Map();
for (const line of readFileSync("Procfile.dev", "utf8").split(/\r?\n/)) {
  if (/^\s*(#|$)/.test(line)) continue;
  const match = /^([\w-]+):\s*(\S.*)$/.exec(line);
  if (!match || commands.has(match[1]))
    throw new Error("Invalid or duplicate Procfile.dev entry: " + line.split(":")[0]);
  commands.set(match[1], match[2]);
}
if (!commands.size) throw new Error("No processes in Procfile.dev");

const groups = [];
function signalGroups(signal) {
  for (const pid of groups) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

let stopping = false;
function stop(code, label) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  console.error(`${label} exited (status ${code}); stopping stack.`);
  signalGroups("SIGTERM");
  setTimeout(() => signalGroups("SIGKILL"), 1000);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => stop(128 + constants.signals[signal], signal));
}

for (const [label, command] of commands) {
  // Each shell leads a separate process group, including its reloaders and workers.
  const child = spawn("bash", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  if (child.pid) groups.push(child.pid);
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => console.log(`[${label}] ${line}`));
  }
  child.on("error", (error) => stop(1, `${label}: ${error.message}`));
  child.on("exit", (code, signal) => stop(code ?? 128 + constants.signals[signal], label));
}
