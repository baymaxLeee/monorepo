import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const pruneScript = resolve(root, "infra/single-vps/prune-images.sh");
const registry = "registry.example:5000/team/project";
const sandbox = registry + "/sandbox-runtime:sha-deadbeef";
const web = registry + "/web:sha-deadbeef";
const dbInit = registry + "/db-init:sha-cafebabe";

function runPrune(t, failure = "") {
  const directory = mkdtempSync(join(tmpdir(), "single-vps-image-prune-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, "docker"),
    `#!/usr/bin/env bash
set -eu
echo "$*" >> "$DOCKER_LOG"
case "$1:$2" in
  compose:-f)
    [[ "$*" == *"config --images" ]] || exit 80
    [ "$FAIL" != compose ] || exit 81
    echo "$COMPOSE"
    ;;
  image:inspect)
    [ "$FAIL" != missing ] || exit 82
    if [ -f "$DELETED" ] && [ "$FAIL" = drift ]; then echo changed; else echo shared-id; fi
    ;;
  ps:--all) echo "$IN_USE" ;;
  image:ls) echo "$IMAGES" ;;
  image:rm)
    [ "$FAIL" != remove ] || exit 83
    touch "$DELETED"
    ;;
  exec:monorepo-runtime-sandbox)
    [ "$FAIL" != ready ] || exit 84
    ;;
  *) exit 91 ;;
esac
`,
    { mode: 0o700 },
  );
  const log = join(directory, "docker.log");
  const result = spawnSync("bash", [pruneScript, sandbox], {
    encoding: "utf8",
    env: {
      PATH: directory + ":" + process.env.PATH,
      DOCKER_LOG: log,
      DELETED: join(directory, "deleted"),
      FAIL: failure,
      COMPOSE: [web, dbInit, web, "postgres:16"].join("\n"),
      IN_USE: [web, registry + "/web:sha-22222222"].join("\n"),
      IMAGES: [
        sandbox,
        web,
        dbInit,
        registry + "/web:sha-11111111",
        registry + "/sandbox-runtime:sha-11111111",
        registry + "/web:sha-22222222",
        registry + "/web:main",
        registry + "/unrelated:sha-11111111",
        "other/project/web:sha-11111111",
        "postgres:sha-11111111",
      ].join("\n"),
    },
  });
  return { calls: readFileSync(log, "utf8").trim().split("\n"), result };
}

test("a fully reused release keeps its exact tags, the separate DB image and container references", (t) => {
  const { calls, result } = runPrune(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    calls.filter((s) => s.startsWith("image rm ")),
    ["image rm " + registry + "/web:sha-11111111", "image rm " + registry + "/sandbox-runtime:sha-11111111"],
  );
  const inspections = calls.filter((s) => s.startsWith("image inspect "));
  assert.equal(inspections.length, 2);
  for (const image of [web, dbInit, sandbox]) assert.ok(inspections.every((line) => line.includes(image)));
  assert.match(calls.join("\n"), /image inspect [^\n]+\nexec monorepo-runtime-sandbox [\s\S]*\/readyz/);
});

test("missing images and invalid compose config prevent any removal", (t) => {
  for (const failure of ["missing", "compose"]) {
    const { calls, result } = runPrune(t, failure);
    assert.notEqual(result.status, 0);
    assert.ok(calls.every((line) => !line.startsWith("image rm ")));
  }
});

test("cleanup errors, a changed image ID and sandbox unavailability fail deployment", (t) => {
  for (const failure of ["remove", "drift", "ready"]) {
    const { result } = runPrune(t, failure);
    assert.notEqual(result.status, 0, failure);
  }
});

test("deployment checks the sandbox before invoking cleanup and declaring success", () => {
  const deploy = readFileSync(resolve(root, "infra/single-vps/deploy.sh"), "utf8");
  assert.match(deploy, /--include='prune-images\.sh'/);
  assert.match(
    deploy,
    /State\.Health\.Status[\s\S]*bash prune-images\.sh '\$\{IMAGE_REGISTRY\}\/sandbox-runtime:\$\{IMAGE_TAG\}'[\s\S]*deploy ok/,
  );
  assert.doesNotMatch(deploy, /docker image prune/);
});
