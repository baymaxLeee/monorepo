import { clearLine, clearScreenDown, createInterface, cursorTo, moveCursor } from "node:readline";
import { Writable } from "node:stream";

import type { parseCliArgs } from "./args.ts";

type LoginOptions = NonNullable<Awaited<ReturnType<typeof parseCliArgs>>>;

export function createProcessLoginTerminal(
  { promptAccount, terminal, values, useTui }: LoginOptions,
  onInterrupt: () => void,
) {
  let muted = !promptAccount;
  const writer = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    terminal,
    historySize: 0,
    crlfDelay: Infinity,
    output: Object.assign(writer, { columns: process.stderr.columns }),
  });
  // Mute immediately on the account newline, even if a paste includes the password.
  if (promptAccount)
    lines.once("line", () => {
      muted = true;
    });
  const input = lines[Symbol.asyncIterator]();
  lines.on("SIGINT", onInterrupt);
  const columns = process.stderr.columns;
  async function credentials() {
    const cancelled = Promise.withResolvers<never>();
    const cancelLogin = () => cancelled.reject(new Error("已退出登录"));
    lines.once("SIGINT", cancelLogin);
    try {
      let account = values.account;
      if (promptAccount) {
        lines.setPrompt(useTui && columns >= 32 ? "Baymax  ·  平台账号  " : "平台账号 ");
        lines.prompt();
        const answer = await Promise.race([input.next(), cancelled.promise]);
        if (answer.done || !answer.value.trim()) throw new Error("请提供账号");
        account = answer.value.trim();
        if (useTui && process.stderr.isTTY) {
          const { visibleWidth } = await import("#tui");
          const rows = Math.floor(visibleWidth(lines.getPrompt() + answer.value) / columns) + 1;
          moveCursor(process.stderr, 0, -rows);
          clearScreenDown(process.stderr);
        }
      }
      if (terminal) process.stderr.write(useTui ? (columns < 22 ? "密码（隐藏） " : "密码（输入时不显示） ") : "密码 ");
      const password = await Promise.race([input.next(), cancelled.promise]);
      muted = false;
      if (useTui && process.stderr.isTTY) {
        cursorTo(process.stderr, 0);
        clearLine(process.stderr, 0);
      } else if (terminal) process.stderr.write("\n");
      if (password.done || !password.value) throw new Error("请提供密码");
      if (useTui) lines.close();
      return JSON.stringify({ account, password: password.value });
    } finally {
      lines.off("SIGINT", cancelLogin);
    }
  }
  return { credentials, input, close: () => lines.close() };
}
