import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

it.skipIf(process.platform !== "darwin")(
  "Electron and a separately built CLI share a live approval, one execution and one history",
  async ({ onTestFinished }) => {
    const cli = await mkdtemp(resolve(tmpdir(), "cli-bundle-"));
    onTestFinished(() => rm(cli, { recursive: true, force: true }));
    await promisify(execFile)("pnpm", ["--filter", "@comer-ai/cli", "build", cli], { timeout: 30_000 });
    const require = createRequire(import.meta.url);
    const executable: string = require("electron");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await promisify(execFile)(
      executable,
      [resolve(import.meta.dirname, "electron-smoke.mjs"), "--cli=" + resolve(cli, "comer")],
      {
        env,
        timeout: 45_000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    expect(result.stdout, result.stderr).toContain("ELECTRON_LOCAL_E2E_PASS");
  },
  50_000,
);
