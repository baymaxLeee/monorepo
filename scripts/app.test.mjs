import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "comer-app-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["justfile", "scripts/app.mjs"]) cpSync(file, join(cwd, file));
  const script = (name, body) => writeFileSync(join(cwd, name), "#!/bin/sh\n" + body, { mode: 0o755 });
  script("scripts/dev-preflight.sh", "echo preflight >> events\nexit $PREFLIGHT");
  script(
    "scripts/dev-orchestrator.sh",
    `
trap 'echo stopped >> events; exit 0' TERM INT
echo dev >> events
touch running
while true; do sleep 0.05; done
`,
  );
  script(
    "pnpm",
    `
echo desktop >> events
printf "%s\\n" "$@" "\${COMER_PLATFORM_URL-unset}"
exit "$RESULT"
`,
  );
  const probe = join(cwd, "probe.mjs");
  writeFileSync(
    probe,
    `
import { existsSync, appendFileSync } from "node:fs";
globalThis.fetch = async url => {
  if (!existsSync("running")) throw new Error("offline");
  if (String(url).includes(":8000")) {
    if (!existsSync("warming")) {
      appendFileSync("warming", "");
      return new Response("starting", { status: 503 });
    }
    appendFileSync("events", "ready\\n");
  }
  return new Response("<title>Comer</title>");
};
`,
  );
  function launch(args, { platform, result = 0, preflight = 0 } = {}) {
    return spawnSync("just", ["app", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        PATH: cwd + ":" + process.env.PATH,
        RESULT: String(result),
        PREFLIGHT: String(preflight),
        NODE_OPTIONS: "--import=" + pathToFileURL(probe).href,
        COMER_PLATFORM_URL: platform,
      },
    });
  }
  const events = () => readFileSync(join(cwd, "events"), "utf8").trim().split("\n");
  return { cwd, launch, events };
}

test("just app starts dev once, waits for readiness and stops its stack on Desktop exit", (t) => {
  const { launch, events } = fixture(t);
  const started = launch([]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, "--dir\napps/desktop\nlaunch\nhttp://localhost:3000\n");
  assert.deepEqual(events(), ["preflight", "dev", "ready", "desktop", "stopped"]);
});

test("explicit dev waits for an existing stack and preserves it on Desktop failure", (t) => {
  const { cwd, launch, events } = fixture(t);
  writeFileSync(join(cwd, "running"), "");
  const started = launch(["dev"], { platform: "https://site.test", result: 17 });
  assert.equal(started.status, 17, started.stderr);
  assert.equal(started.stdout, "--dir\napps/desktop\nlaunch\nhttp://localhost:3000\n");
  assert.deepEqual(events(), ["ready", "desktop"]);
});

test("a failed dev preflight prevents Desktop launch", (t) => {
  const { launch, events } = fixture(t);
  const started = launch(["dev"], { preflight: 23 });
  assert.equal(started.status, 23, started.stderr);
  assert.deepEqual(events(), ["preflight"]);
});

test("custom and VPS sites skip dev, and invalid targets launch nothing", (t) => {
  const { cwd, launch, events } = fixture(t);
  const platform = "https://site.test";
  for (const invalid of ["local", "unknown"]) {
    const rejected = launch([invalid]);
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout, "");
    assert.equal(existsSync(join(cwd, "events")), false);
  }
  const custom = launch([], { platform });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout, "--dir\napps/desktop\nlaunch\nhttps://site.test\n");
  const vps = launch(["vps"], { platform });
  assert.equal(vps.status, 0, vps.stderr);
  assert.equal(vps.stdout, "--dir\napps/desktop\nlaunch\nunset\n");
  assert.deepEqual(events(), ["desktop", "desktop"]);
});
