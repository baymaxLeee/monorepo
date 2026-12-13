import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "baymax ' ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const bin = join(home, ".local/bin");
  const entry = join(bin, "baymax");
  const target = join(repo, "apps/cli/dist/baymax");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "apps/cli/dist"), { recursive: true });
  mkdirSync(home);
  copyFileSync("justfile", join(repo, "justfile"));
  writeFileSync(join(repo, "scripts/build-target.sh"), '#!/bin/sh\n[ "$1" = cli ] || exit 1\nexit "$BUILD_EXIT"\n', {
    mode: 0o755,
  });
  writeFileSync(target, '#!/bin/sh\npwd\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const install = (code = 0) =>
    spawnSync("just", ["install-cli"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, HOME: home, BUILD_EXIT: String(code) },
    });
  return { root, bin, entry, target, install };
}

test("install-cli links baymax on the user PATH and can be repeated", (t) => {
  const { root, bin, entry, target, install } = fixture(t);
  for (let i = 0; i < 2; i++) {
    const result = install();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readlinkSync(entry), target);
  }
  const args = ["exec", "--json", "a b ' $HOME *"];
  const run = spawnSync("baymax", args, { cwd: root, encoding: "utf8", env: { PATH: bin } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, [root, ...args, ""].join("\n"));
});

test("install-cli stops on build failure and never replaces another command", (t) => {
  const { bin, entry, install } = fixture(t);
  assert.equal(install(3).status, 3);
  assert.equal(existsSync(entry), false);
  mkdirSync(bin, { recursive: true });
  writeFileSync(entry, "existing command");
  assert.equal(install().status, 1);
  assert.equal(readFileSync(entry, "utf8"), "existing command");
});
