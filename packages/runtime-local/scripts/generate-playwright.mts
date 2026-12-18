import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { discoverInstalledMcpServer } from "@repo/runtime-core";

// Release-time discovery. Ordinary turns, including offline ones, use the pinned schemas.
const cwd = await mkdtemp(join(tmpdir(), "playwright-catalog-"));
const signal = AbortSignal.timeout(30_000);
const server = spawn(
  "playwright-mcp",
  ["--host", "127.0.0.1", "--port", "0", "--browser", "chrome", "--isolated", "--no-webmcp"],
  {
    cwd,
    signal,
    stdio: ["ignore", "ignore", "pipe"],
  },
);
const ready = Promise.withResolvers<string>();
server.once("error", ready.reject);
server.once("exit", () => ready.reject(new Error("Playwright MCP stopped before discovery")));
const lines = createInterface({ input: server.stderr });
lines.on("line", (line) => {
  const match = /^Listening on (http:\/\/127\.0\.0\.1:\d+)$/u.exec(line.trim());
  if (match) ready.resolve(match[1] + "/mcp");
});
try {
  const inventory = await discoverInstalledMcpServer("playwright", await ready.promise, {}, signal);
  if (!inventory.tools.some((tool) => tool.name === "browser_navigate"))
    throw new Error("Invalid Playwright inventory");
  await writeFile(
    new URL("../../../plugins/playwright/tools.generated.json", import.meta.url),
    JSON.stringify(inventory.tools, null, 2) + "\n",
  );
} finally {
  lines.close();
  if (server.pid && server.exitCode === null && !server.signalCode) {
    const closed = once(server, "close");
    server.kill();
    await closed;
  }
  await rm(cwd, { recursive: true, force: true });
}
