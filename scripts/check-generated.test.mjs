import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";

test("generated output check detects untracked, modified and deleted bindings against the index", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "generated-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const check = () => run("bash", join(import.meta.dirname, "check-generated.sh"));
  const file = "apps/backend/libs/inner-api-go/gen/new.pb.go";
  assert.equal(run("git", "init", "-q").status, 0);
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), "generated");
  assert.equal(check().status, 1);
  assert.ok(check().stderr.includes(file));
  assert.equal(run("git", "add", file).status, 0);
  assert.equal(check().status, 0);
  writeFileSync(join(cwd, file), "stale");
  assert.equal(check().status, 1);
  rmSync(join(cwd, file));
  assert.equal(check().status, 1);
});
