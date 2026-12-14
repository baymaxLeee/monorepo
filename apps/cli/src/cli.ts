#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { safeText } from "./core/messages.ts";
import { main } from "./main.ts";

setupCli();
void main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(safeText(error instanceof Error ? error.message : "本地命令失败") + "\n");
  process.exitCode = 1;
});
