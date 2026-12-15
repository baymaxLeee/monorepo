import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

test("development step bundle contains no runtime-private package imports", async () => {
  const serviceRoot = resolve(import.meta.dirname, "..");
  await execFileAsync(process.execPath, ["--import", "tsx", "scripts/build-workflows.ts"], {
    cwd: serviceRoot,
  });

  const steps = await readFile(resolve(serviceRoot, "node_modules/.workflow-dev/steps.mjs"), "utf8");
  assert.doesNotMatch(steps, /(?:from\s+|import\s*)["']#runtime\//);
});
