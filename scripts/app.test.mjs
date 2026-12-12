import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("./app.mjs", import.meta.url));

async function withCommands(commands, run) {
  const directory = mkdtempSync(path.join(tmpdir(), "monorepo-app-test-"));
  try {
    for (const [name, body] of Object.entries(commands)) {
      const file = path.join(directory, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    }
    return await run(directory, { ...process.env, PATH: `${directory}:${process.env.PATH}`, APP_TEST_DIR: directory });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// A running developer stack must never satisfy a fixture's readiness check.
function localAppArgs(directory) {
  const preload = path.join(directory, "local-platform.mjs");
  writeFileSync(
    preload,
    `
    import { readFileSync } from "node:fs";
    const request = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (url !== "http://localhost:3000/") throw new Error("Unexpected readiness URL");
      const port = readFileSync(process.env.APP_TEST_DIR + "/port", "utf8");
      return request("http://127.0.0.1:" + port + "/", options);
    };
  `,
  );
  return ["--import", preload, app];
}

function devStack(removeSocket) {
  return `
touch "$APP_TEST_DIR/.overmind.sock"
exec ${JSON.stringify(process.execPath)} -e '
  const fs = require("node:fs");
  const server = require("node:http").createServer((_, response) => response.end("ok"));
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(process.env.APP_TEST_DIR + "/port", String(server.address().port));
  });
  process.on("SIGINT", () => {
    fs.appendFileSync(process.env.APP_TEST_DIR + "/events", "stack-int\\n");
    if (${removeSocket}) fs.rmSync(process.env.APP_TEST_DIR + "/.overmind.sock", { force: true });
    process.exit(0);
  });
'
`;
}

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  assert.fail(message);
}

test("VPS mode passes the selected root URL to Electron without starting local dev", async () => {
  await withCommands({ just: "exit 99", pnpm: 'printf "%s\\n" "$@" > "$APP_TEST_DIR/args"' }, (directory, env) => {
    const result = spawnSync(process.execPath, [app, "vps"], {
      env: { ...env, DESKTOP_PLATFORM_URL: "http://vps.test:8080/" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(path.join(directory, "args"), "utf8").trim().split("\n"), [
      "--dir",
      "apps/frontend/apps/desktop",
      "launch",
      "--platform-url=http://vps.test:8080/",
      "--allow-http",
    ]);
  });
});

test("a failed local dev stack prevents Electron from launching", async () => {
  await withCommands({ just: "exit 17", pnpm: 'touch "$APP_TEST_DIR/electron-started"' }, (directory, env) => {
    const result = spawnSync(process.execPath, localAppArgs(directory), {
      cwd: directory,
      env,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /just dev exited with status 17/);
    assert.throws(() => readFileSync(path.join(directory, "electron-started")));
  });
});

test("Ctrl-C lets the foreground Overmind client stop its owned server", async () => {
  await withCommands(
    {
      just: devStack(true),
      overmind: 'printf "%s\\n" "$@" > "$APP_TEST_DIR/unexpected-overmind-quit"',
      pnpm: 'touch "$APP_TEST_DIR/electron-started"; trap "exit 0" TERM INT; while :; do sleep 1; done',
    },
    async (directory, env) => {
      const child = spawn(process.execPath, localAppArgs(directory), { cwd: directory, env, stdio: "ignore" });
      await waitUntil(() => existsSync(path.join(directory, "electron-started")), "Electron did not start");
      child.kill("SIGINT");
      const result = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      assert.equal(result.signal, null);
      assert.equal(result.code, 130);
      assert.equal(readFileSync(path.join(directory, "events"), "utf8"), "stack-int\n");
      assert.equal(existsSync(path.join(directory, "unexpected-overmind-quit")), false);
      assert.equal(existsSync(path.join(directory, ".overmind.sock")), false);
    },
  );
});

test("Ctrl-C falls back to quit when the foreground Overmind client leaves its server behind", async () => {
  await withCommands(
    {
      just: devStack(false),
      overmind:
        'printf "overmind-quit\\n" >> "$APP_TEST_DIR/events"; printf "%s\\n" "$@" > "$APP_TEST_DIR/overmind-args"; rm -f "$3"',
      pnpm: 'touch "$APP_TEST_DIR/electron-started"; trap "exit 0" TERM INT; while :; do sleep 1; done',
    },
    async (directory, env) => {
      const child = spawn(process.execPath, localAppArgs(directory), { cwd: directory, env, stdio: "ignore" });
      await waitUntil(() => existsSync(path.join(directory, "electron-started")), "Electron did not start");
      child.kill("SIGINT");
      const result = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      assert.equal(result.signal, null);
      assert.equal(result.code, 130);
      assert.equal(readFileSync(path.join(directory, "events"), "utf8"), "stack-int\novermind-quit\n");
      assert.deepEqual(readFileSync(path.join(directory, "overmind-args"), "utf8").trim().split("\n"), [
        "quit",
        "-s",
        path.join(realpathSync(directory), ".overmind.sock"),
      ]);
      assert.equal(existsSync(path.join(directory, ".overmind.sock")), false);
    },
  );
});
