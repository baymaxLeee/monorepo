import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { discoverInstalledMcpServer } from "@repo/runtime-core";

import { PlaywrightTransport } from "../src/runtime/playwright.ts";

// Discovery uses the exact CLI shipped to both clients, without acquiring any Chrome tabs.
const cli = fileURLToPath(new URL("cli.js", import.meta.resolve("@playwright/mcp/package.json")));
const inventory = await discoverInstalledMcpServer(
  "playwright",
  new PlaywrightTransport(process.execPath, cli, tmpdir(), undefined),
  AbortSignal.timeout(30_000),
);
if (!inventory.tools.some((tool) => tool.name === "browser_navigate")) throw new Error("Invalid Playwright inventory");
await writeFile(
  new URL("../../../plugins/playwright/tools.generated.json", import.meta.url),
  JSON.stringify(inventory.tools, null, 2) + "\n",
);
