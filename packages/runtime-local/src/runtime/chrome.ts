import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { O_EXLOCK } from "../runtime-home";

export const chromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const run = promisify(execFile);

// Chrome retains its last debugging port even when debugging is off. A
// different local application may be listening there now.
async function isChromeListener(port: number, uid: number) {
  const socket = "127.0.0.1:" + port;
  const listeners = await run("/usr/sbin/lsof", [
    "-a",
    "-nP",
    "-sTCP:LISTEN",
    "-iTCP@" + socket,
    "-u",
    String(uid),
    "-Fpn",
  ]).catch(() => undefined);
  const pid = listeners?.stdout.match(/^p(\d+)\n/u)?.[1];
  if (!pid || !listeners?.stdout.split("\n").includes("n" + socket)) return false;
  const owner = await run("/bin/ps", ["-p", pid, "-o", "comm="]).catch(() => undefined);
  return owner?.stdout.trim() === chromeExecutable;
}

// Use only the running browser's own endpoint. Auto-discovery also probes
// unrelated developer ports and may delete Chrome's file on connection failure.
export async function acquireChrome(directory: string) {
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const port = await open(
    join(directory, "DevToolsActivePort"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    if (error.code === "EAGAIN") throw new Error("另一项任务正在使用此 Chrome，请等它结束后再试。");
    throw new Error("无法读取 Chrome 调试端点，请检查 Chrome 的远程调试设置。");
  });
  if (!port) return;
  try {
    const stat = await port.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)
      throw new Error("Chrome 调试端点必须由当前用户持有。");
    const match = /^(\d{1,5})\r?\n(\/devtools\/browser(?:\/[a-zA-Z0-9-]+)?)$/u.exec(
      (await port.readFile("utf8")).trim(),
    );
    if (!match || Number(match[1]) === 0 || Number(match[1]) > 65535)
      throw new Error("请在 Chrome 的 chrome://inspect/#remote-debugging 检查远程调试设置。");
    if (!(await isChromeListener(Number(match[1]), stat.uid)))
      throw new Error("未找到正在调试的 Google Chrome。请启动 Chrome 并检查 chrome://inspect/#remote-debugging。");
    return { endpoint: `ws://127.0.0.1:${Number(match[1])}${match[2]}`, release: () => port.close() };
  } catch (error) {
    await port.close();
    throw error;
  }
}
