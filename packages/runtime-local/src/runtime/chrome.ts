import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { ensureRuntimeHome, holdRuntimeDirectory } from "../runtime-home";

export const chromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const run = promisify(execFile);

async function output(file: string, args: string[]) {
  try {
    return (await run(file, args)).stdout;
  } catch (error) {
    const failure = error as { code?: number; stderr?: string; stdout?: string };
    // lsof returns 1 with no output for no matching listener, as does ps
    // if a process disappeared between discovery and verification.
    if (failure.code === 1 && !failure.stderr && !failure.stdout) return "";
    throw new Error("无法核实本机 Chrome 的监听进程，已停止连接。");
  }
}

// Chrome's interactive approval mode accepts /devtools/browser without a
// browser GUID. macOS may deny access to the entire Chrome profile even
// while that endpoint is enabled. Inspect only the user's loopback listeners.
export async function findUserChrome(query = output) {
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const listing = await query("/usr/sbin/lsof", [
    "-a",
    "-nP",
    "-u",
    String(process.getuid!()),
    "-c",
    "/^Google Chrome$/",
    "-sTCP:LISTEN",
    "-iTCP@127.0.0.1",
    "-Fpn",
  ]);
  const endpoints = new Set<string>();
  for (const record of listing.split(/^p/mu)) {
    const [pid, ...fields] = record.split("\n");
    if (!/^\d+$/u.test(pid)) continue;
    const ports = fields.flatMap((field) => {
      const match = /^n127\.0\.0\.1:(\d{1,5})$/u.exec(field);
      return match && Number(match[1]) > 0 && Number(match[1]) <= 65535 ? [match[1]] : [];
    });
    if (!ports.length) continue;
    const path = await query("/bin/ps", ["-p", pid, "-o", "comm="]);
    if (path.trim() !== chromeExecutable) continue;
    const args = await query("/bin/ps", ["-ww", "-p", pid, "-o", "args="]);
    if (
      !args.trim() ||
      /(?:^|\s)--(?:user-data-dir|headless|remote-debugging-port|remote-debugging-pipe|type)(?:[=\s]|$)/u.test(args)
    )
      continue;
    for (const port of ports) endpoints.add("ws://127.0.0.1:" + port + "/devtools/browser");
  }
  if (endpoints.size > 1) throw new Error("检测到多个 Chrome 监听端口，无法确认远程调试目标，已停止连接。");
  return endpoints.values().next().value;
}

export async function acquireChrome(findEndpoint: () => Promise<string | undefined>) {
  const endpoint = await findEndpoint();
  if (!endpoint) return;
  // Use our own lock, independent of the Chrome profile and the current session.
  const { directory } = ensureRuntimeHome(join(tmpdir(), "comer-chrome-" + process.getuid?.()));
  try {
    return { endpoint, release: holdRuntimeDirectory(directory) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN")
      throw new Error("另一项任务正在使用此 Chrome，请等它结束后再试。");
    throw error;
  }
}
