import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const preflight = join(repository, "scripts/dev-preflight.sh");
const directories = [];

after(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture({ frontendInstalled }) {
  const directory = await mkdtemp(join(tmpdir(), "dev-preflight-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  await mkdir(join(directory, "scripts"), { recursive: true });
  await mkdir(join(directory, "apps/frontend/node_modules/.bin"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(bin, "python3"), "#!/bin/sh\nexit 0\n");
  await writeFile(
    join(bin, "docker"),
    '#!/bin/sh\nif [ "$1" = ps ] && [ "$2" = --format ]; then printf \'monorepo-postgres\\nmonorepo-redis\\n\'; fi\n',
  );
  await writeFile(join(bin, "lsof"), "#!/bin/sh\nexit 1\n");
  await Promise.all(["python3", "docker", "lsof"].map((name) => chmod(join(bin, name), 0o755)));
  if (frontendInstalled) {
    await symlink(process.execPath, join(directory, "apps/frontend/node_modules/.bin/vitest"));
  }
  return { directory, bin };
}

test("dev preflight accepts pnpm-linked frontend tools without a nested virtual store", async () => {
  const { directory, bin } = await fixture({ frontendInstalled: true });
  const result = spawnSync(preflight, [], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Dev preflight OK/);
});

test("dev preflight still rejects a missing frontend installation", async () => {
  const { directory, bin } = await fixture({ frontendInstalled: false });
  const result = spawnSync(preflight, [], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Frontend deps missing/);
});
