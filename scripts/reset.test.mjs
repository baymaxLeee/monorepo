import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "reset-cli-"));
  const repository = join(directory, "repo");
  const bin = join(directory, "bin");
  const log = join(directory, "calls.log");

  mkdirSync(join(repository, "scripts"), { recursive: true });
  mkdirSync(join(repository, "infra", "single-vps"), { recursive: true });
  mkdirSync(bin);
  cpSync(resolve(root, "scripts/reset.sh"), join(repository, "scripts/reset.sh"));
  cpSync(
    resolve(root, "infra/single-vps/reset-application-data.sh"),
    join(repository, "infra/single-vps/reset-application-data.sh"),
  );
  writeFileSync(
    join(repository, "scripts/reset-application-data.sh"),
    '#!/usr/bin/env bash\nprintf "local-owner\\n" >> "$RESET_TEST_LOG"\n',
  );
  writeFileSync(join(bin, "ssh"), '#!/usr/bin/env bash\nprintf "ssh:%s\\n" "$*" >> "$RESET_TEST_LOG"\n');
  writeFileSync(join(bin, "rsync"), '#!/usr/bin/env bash\nprintf "rsync:%s\\n" "$*" >> "$RESET_TEST_LOG"\n');

  for (const executable of [
    join(repository, "scripts/reset.sh"),
    join(repository, "scripts/reset-application-data.sh"),
    join(bin, "ssh"),
    join(bin, "rsync"),
  ]) {
    chmodSync(executable, 0o755);
  }

  return {
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RESET_TEST_LOG: log,
    },
    log,
    script: join(repository, "scripts/reset.sh"),
  };
}

test("dev reset delegates to the sole local reset owner", (context) => {
  const setup = fixture();
  context.after(setup.cleanup);

  const result = spawnSync(setup.script, ["dev"], { encoding: "utf8", env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(setup.log, "utf8"), "local-owner\n");
});

test("vps reset validates, syncs and executes the sole remote reset owner", (context) => {
  const setup = fixture();
  context.after(setup.cleanup);

  const result = spawnSync(setup.script, ["vps", "ops@example.test"], {
    encoding: "utf8",
    env: { ...setup.env, VPS_DEPLOY_DIR: "/srv/monorepo" },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(setup.log, "utf8"),
    [
      "ssh:ops@example.test test -f '/srv/monorepo/.env' && test -f '/srv/monorepo/docker-compose.prod.yml'",
      `rsync:-az ${resolve(dirname(setup.script), "../infra/single-vps/reset-application-data.sh")} ops@example.test:/srv/monorepo/reset-application-data.sh`,
      "ssh:ops@example.test cd '/srv/monorepo' && bash reset-application-data.sh",
      "",
    ].join("\n"),
  );
});

test("reset rejects unknown targets and unsafe remotes", (context) => {
  const setup = fixture();
  context.after(setup.cleanup);

  const unknown = spawnSync(setup.script, ["production"], { encoding: "utf8", env: setup.env });
  const unsafe = spawnSync(setup.script, ["vps", "host;touch /tmp/no"], {
    encoding: "utf8",
    env: setup.env,
  });

  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Usage:/);
  assert.equal(unsafe.status, 2);
  assert.match(unsafe.stderr, /unsafe VPS remote/);
});

test("dev reset clears Desktop and Storage before rebuilding from seeds", (context) => {
  const setup = fixture();
  context.after(setup.cleanup);
  const repository = resolve(dirname(setup.script), "..");
  const temporary = dirname(repository);
  const userHome = join(temporary, "user");
  const profile =
    process.platform === "darwin"
      ? join(userHome, "Library/Application Support/desktop")
      : join(userHome, ".config/desktop");
  const runtime = join(userHome, ".monorepo-agent");
  const storage = join(repository, "apps/backend/services/storage/data");
  const project = join(userHome, "project");
  for (const directory of [runtime, profile, storage, project]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "sentinel"), "existing");
  }

  cpSync(join(root, "scripts/reset-application-data.sh"), join(repository, "scripts/reset-application-data.sh"));
  const desktop = "apps/frontend/apps/desktop";
  cpSync(join(root, desktop, "scripts/reset-dev-data.mjs"), join(repository, desktop, "scripts/reset-dev-data.mjs"));
  cpSync(join(root, desktop, "electron/runtime-home.ts"), join(repository, desktop, "electron/runtime-home.ts"));
  cpSync(join(root, desktop, "package.json"), join(repository, desktop, "package.json"));
  for (const executable of [
    "bin/docker",
    "bin/just",
    "repo/scripts/wait-for-postgres.sh",
    "repo/scripts/workflow-postgres-bootstrap.sh",
    "repo/scripts/db-bootstrap.sh",
  ]) {
    writeFileSync(join(temporary, executable), '#!/bin/sh\necho "$0 $*" >> "$RESET_TEST_LOG"\n', { mode: 0o755 });
  }
  const env = { ...setup.env, HOME: userHome, XDG_CONFIG_HOME: join(userHome, ".config"), MONOREPO_AGENT_HOME: "" };
  const reset = (overrides = {}) =>
    spawnSync(setup.script, ["dev"], { encoding: "utf8", env: { ...env, ...overrides } });
  assert.notEqual(reset({ MONOREPO_AGENT_HOME: "relative" }).status, 0);
  writeFileSync(join(profile, "SingletonLock"), "busy");
  assert.match(reset().stderr, /Quit Desktop/);
  rmSync(join(profile, "SingletonLock"));
  const lock = join(profile, "SingletonLock");
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  for (const owner of [`${hostname()}-${process.pid}`, `other-${hostname()}-${exited.pid}`, "unknown"]) {
    symlinkSync(owner, lock);
    assert.match(reset().stderr, /Quit Desktop/);
    assert.equal(existsSync(join(profile, "sentinel")), true);
    rmSync(lock);
  }
  assert.equal(existsSync(setup.log), false);
  symlinkSync(`${hostname()}-${exited.pid}`, lock);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = reset();
    assert.equal(result.status, 0, result.stderr);
    for (const directory of [runtime, profile, storage]) assert.equal(existsSync(join(directory, "sentinel")), false);
    assert.equal(existsSync(join(project, "sentinel")), true);
  }
  const identity = join(project, "sessions", "a".repeat(64));
  mkdirSync(identity, { recursive: true });
  writeFileSync(join(identity, "runtime-v3.sqlite"), "old schema");
  const custom = reset({ MONOREPO_AGENT_HOME: project });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(existsSync(identity), false);
  assert.equal(existsSync(join(project, "sentinel")), true);
  const calls = readFileSync(setup.log, "utf8");
  assert.match(calls, /bin\/just --justfile .*\/repo\/Justfile up/);
  assert.doesNotMatch(calls, /wait-for-postgres|workflow-postgres-bootstrap|db-bootstrap/);
});
