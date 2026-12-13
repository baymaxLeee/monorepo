import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";

test("dev-shell runs Procfile commands once and stops sibling groups on failure", (t) => {
  const cwd = mkdtempSync(resolve(tmpdir(), "dev-stack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["justfile", "scripts/dev-stack.mjs"]) cpSync(resolve(file), resolve(cwd, file));
  writeFileSync(resolve(cwd, "scripts/dev-preflight.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(
    resolve(cwd, "Procfile.dev"),
    `# ignore

worker: trap 'echo stopped; exit 0' TERM; touch ready; while true; do sleep 1; done
app: while [ ! -f ready ]; do sleep 0.05; done; echo 'hello: world'; exit 23
`,
  );
  const result = spawnSync("just", ["dev-shell"], {
    cwd,
    encoding: "utf8",
    timeout: 6000,
    env: { PATH: cwd + ":" + process.env.PATH },
  });
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(result.stdout.match(/\[app\] hello: world/g), ["[app] hello: world"]);
  assert.match(result.stdout, /\[worker\] stopped/);
});

test("invalid or duplicate Procfile entries fail before launching any command", (t) => {
  const cwd = mkdtempSync(resolve(tmpdir(), "dev-invalid-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const line of ["bad entry", "app: echo duplicate"]) {
    writeFileSync(resolve(cwd, "Procfile.dev"), "app: echo launched\n" + line + "\n");
    const result = spawnSync(process.execPath, [resolve("scripts/dev-stack.mjs")], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid or duplicate/);
    assert.equal(result.stdout, "");
  }
});
