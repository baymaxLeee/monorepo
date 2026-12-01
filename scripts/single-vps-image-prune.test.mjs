import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pruneScript = resolve(root, "infra/single-vps/prune-images.sh");
const deployScript = resolve(root, "infra/single-vps/deploy.sh");
const sandboxImage = "registry.example/monorepo/sandbox-runtime:sha-deadbeef";

function runPrune({ failPrune = false, imageExists = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "single-vps-image-prune-"));
  const docker = join(directory, "docker");
  const log = join(directory, "docker.log");
  const pin = join(directory, "pin-active");
  writeFileSync(
    docker,
    `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$1:$2" in
  image:inspect)
    [ "\${FAKE_IMAGE_EXISTS}" = "true" ]
    ;;
  create:--name)
    touch "$PIN_STATE"
    ;;
  image:prune)
    [ -f "$PIN_STATE" ] || exit 90
    [ "\${FAKE_PRUNE_FAIL}" != "true" ] || exit 42
    ;;
  rm:--force)
    rm -f "$PIN_STATE"
    ;;
  *)
    exit 91
    ;;
esac
`,
  );
  chmodSync(docker, 0o700);

  const result = spawnSync("bash", [pruneScript, sandboxImage], {
    encoding: "utf8",
    env: {
      ...process.env,
      DOCKER_LOG: log,
      FAKE_IMAGE_EXISTS: String(imageExists),
      FAKE_PRUNE_FAIL: String(failPrune),
      PATH: `${directory}:${process.env.PATH}`,
      PIN_STATE: pin,
    },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  const pinExists = (() => {
    try {
      readFileSync(pin);
      return true;
    } catch {
      return false;
    }
  })();
  rmSync(directory, { force: true, recursive: true });
  return { calls, pinExists, result };
}

test("prunes every unused image while pinning the current sandbox image", () => {
  const { calls, pinExists, result } = runPrune();

  assert.equal(result.status, 0, result.stderr);
  assert.match(calls[0], /^image inspect /);
  assert.match(calls[1], new RegExp(`^create --name \\S+ ${sandboxImage}$`));
  assert.equal(calls[2], "image prune --all --force");
  assert.match(calls[3], /^rm --force /);
  assert.equal(pinExists, false);
});

test("removes the sandbox pin when pruning fails", () => {
  const { calls, pinExists, result } = runPrune({ failPrune: true });

  assert.equal(result.status, 42);
  assert.equal(calls[2], "image prune --all --force");
  assert.match(calls[3], /^rm --force /);
  assert.equal(pinExists, false);
});

test("does not prune when the current sandbox image is unavailable", () => {
  const { calls, pinExists, result } = runPrune({ imageExists: false });

  assert.notEqual(result.status, 0);
  assert.deepEqual(calls, [`image inspect ${sandboxImage}`]);
  assert.equal(pinExists, false);
});

test("successful deployments sync and invoke the guarded image cleanup", () => {
  const deploy = readFileSync(deployScript, "utf8");

  assert.match(deploy, /--include='prune-images\.sh'/);
  assert.match(deploy, /bash prune-images\.sh '\$\{IMAGE_REGISTRY\}\/sandbox-runtime:\$\{IMAGE_TAG\}'/);
  assert.doesNotMatch(deploy, /docker image prune -f/);
});
