import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("just app starts only Desktop and leaves the development stack to just dev", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "comer-app-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync("justfile", join(cwd, "justfile"));
  writeFileSync(join(cwd, "pnpm"), '#!/bin/sh\nprintf "%s\\n" "$@" "$COMER_PLATFORM_URL"\nexit "$RESULT"\n', {
    mode: 0o755,
  });
  const launch = (args, result = 0) =>
    spawnSync("just", ["app", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: cwd + ":" + process.env.PATH,
        RESULT: String(result),
        COMER_PLATFORM_URL: "https://site.test",
      },
    });
  const started = launch([]);
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(started.stdout.trim().split("\n"), ["--dir", "apps/desktop", "launch", "https://site.test"]);
  assert.equal(launch([], 17).status, 17);
  for (const retired of ["local", "vps"]) {
    const rejected = launch([retired]);
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout, "");
  }
});
