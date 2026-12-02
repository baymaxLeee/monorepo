import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
