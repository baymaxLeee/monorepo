import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { ensureRuntimeHome } from "./runtime-home";

export function endpoint(home: string) {
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const { directory, stat } = ensureRuntimeHome(home);
  const key = createHash("sha256").update(`${stat.dev}:${stat.ino}`).digest("hex").slice(0, 32);
  const control = join("/private/tmp", `comer-${process.getuid?.()}-${key}`);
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
// One 10 MiB attachment fits after base64 encoding. A stalled peer never blocks another.
const backlogBytes = 16 * 1024 * 1024;
const backlogFrames = 256;
class FrameWriter {
  private readonly queue: Buffer[] = [];
  private bytes = 0;
  private blocked = false;
  private ending = false;
  constructor(private readonly socket: Socket) {
    socket.once("close", () => {
      this.queue.length = 0;
      this.bytes = 0;
    });
  }

  write(frame: Buffer) {
    if (this.ending) return;
    if (!this.blocked) {
      this.send(frame);
      return;
    }
    if (this.queue.length >= backlogFrames || this.bytes + frame.length + this.socket.writableLength > backlogBytes) {
      this.socket.destroy(new Error("本地订阅积压，请重新连接并核对会话状态"));
      return;
    }
    this.bytes += frame.length;
    this.queue.push(frame);
  }

  end() {
    if (this.ending || this.socket.destroyed) return;
    this.ending = true;
    const timer = setTimeout(() => this.socket.destroy(), 10_000).unref();
    this.socket.once("close", () => clearTimeout(timer));
    if (!this.blocked) this.socket.destroySoon();
  }

  private send(frame: Buffer) {
    if (this.socket.write(frame)) return;
    this.blocked = true;
    this.socket.once("drain", () => {
      this.blocked = false;
      while (this.socket.writable && !this.blocked && this.queue.length) {
        const next = this.queue.shift()!;
        this.bytes -= next.length;
        this.send(next);
      }
      if (this.ending && !this.blocked && this.socket.writable) this.socket.destroySoon();
    });
  }
}

const writers = new WeakMap<Socket, FrameWriter>();

export function writeFrame(socket: Socket, value: unknown) {
  if (!socket.writable) return;
  let writer = writers.get(socket);
  if (!writer) {
    writer = new FrameWriter(socket);
    writers.set(socket, writer);
  }
  writer.write(Buffer.from(JSON.stringify(value) + "\n"));
}

export function endFrames(socket: Socket) {
  const writer = writers.get(socket);
  if (writer) writer.end();
  else socket.destroySoon();
}
