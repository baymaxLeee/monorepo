import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execute = promisify(execFile);

it.skipIf(process.platform !== "darwin")(
  "installs @comer-ai/cli offline with the comer command and a bundled runtime",
  async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "comer package "));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const env = { ...process.env, npm_config_cache: join(root, "cache") };
    await execute("just", ["cli-package", root], { cwd: resolve(import.meta.dirname, "../../.."), env });
    const archives = (await readdir(root)).filter((name) => name.endsWith(".tgz"));
    expect(archives).toHaveLength(1);
    const prefix = join(root, "install");
    await execute("npm", ["install", "-g", "--prefix", prefix, "--offline", "--ignore-scripts", archives[0]!], {
      cwd: root,
      env,
    });
    const manifest = JSON.parse(await readFile(join(prefix, "lib/node_modules/@comer-ai/cli/package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "@comer-ai/cli", os: ["darwin"], cpu: [process.arch] });
    expect(manifest.dependencies).toBeUndefined();
    const { stdout } = await execute(join(prefix, "bin/comer"), ["--help"], {
      cwd: root,
      env: { COMER_HOME: join(root, "state"), PATH: "/usr/bin:/bin" },
    });
    expect(stdout).toContain("Comer\n\ncomer [chat]");
  },
  60_000,
);
