import { constants } from "node:buffer";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export function endpoint(home: string) {
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const directory = realpathSync(home);
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n) !== 0n)
    throw new Error("运行目录必须属于当前用户且不可由其他用户写入");
  const key = createHash("sha256").update(`${stat.dev}:${stat.ino}`).digest("hex").slice(0, 32);
  const control = join("/private/tmp", `monorepo-agent-${process.getuid?.()}-${key}`);
  mkdirSync(control, { mode: 0o700, recursive: true });
  const owner = lstatSync(control);
  if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o077) !== 0)
    throw new Error("本地运行端点目录不安全");
  return { directory, control, path: join(control, "server.sock") };
}

// LF-only framing and UTF-8 assembly adapted under the MIT license (LICENSE.local).
// Never treat EOF as a complete request. A transport cut must not dispatch half a command.
export function readFrames(socket: Socket, receive: (value: unknown) => void) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    try {
      const text = decoder.write(chunk);
      let start = 0;
      for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
        const line = buffer + text.slice(start, newline);
        buffer = "";
        start = newline + 1;
        receive(JSON.parse(line));
      }
      buffer += text.slice(start);
    } catch {
      socket.destroy(new Error("无效的本地消息帧"));
    }
  });
}
export function writeFrame(socket: Socket, value: unknown) {
  if (!socket.writable) return;
  if (socket.writableNeedDrain && socket.writableLength >= constants.MAX_STRING_LENGTH) {
    socket.destroy(new Error("本地订阅积压，请重新连接"));
    return;
  }
  socket.write(JSON.stringify(value) + "\n");
}
