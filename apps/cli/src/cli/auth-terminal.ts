import { createInterface } from "node:readline";
import { Writable } from "node:stream";

import type { parseCliArgs } from "./args.ts";

export function createProcessLoginTerminal(
  { terminal, values, useTui, interactive }: NonNullable<Awaited<ReturnType<typeof parseCliArgs>>>,
  onInterrupt: () => void,
) {
  let muted = !!values.account;
  const lines =
    (!useTui && interactive) || muted
      ? createInterface({
          input: process.stdin,
          terminal,
          historySize: 0,
          crlfDelay: Infinity,
          output: new Writable({
            write(chunk, _encoding, done) {
              if (!muted) process.stderr.write(chunk);
              done();
            },
          }),
        })
      : undefined;
  const input = lines?.[Symbol.asyncIterator]();
  lines?.on("SIGINT", () => {
    lines.close();
    onInterrupt();
  });
  async function credentials() {
    if (!values.account) return;
    if (terminal) process.stderr.write("密码（输入时不显示） ");
    const answer = await input!.next();
    muted = false;
    if (terminal) process.stderr.write("\n");
    if (useTui || !interactive) lines?.close();
    if (answer.done || !answer.value) throw new Error("请提供密码");
    return JSON.stringify({ account: values.account, password: answer.value });
  }
  return { credentials, input, close: () => lines?.close() };
}
