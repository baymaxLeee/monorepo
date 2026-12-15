import { createInterface } from "node:readline";

export function terminalInput(terminal: boolean, onInterrupt: () => void) {
  const lines = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal,
    historySize: 0,
    crlfDelay: Infinity,
  });
  lines.on("SIGINT", () => {
    lines.close();
    onInterrupt();
  });
  return { lines: lines[Symbol.asyncIterator](), close: () => lines.close() };
}
