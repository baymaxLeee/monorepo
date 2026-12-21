import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

test("cached Go tools run once from the caller and clean up on success and failure", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cached-go-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "gomodcache");
  const caller = join(root, "caller");
  const module = "example.com/tool";
  const packageName = `${module}/cmd/tool`;
  const version = "v1.2.3";
  mkdirSync(join(cache, `${module}@${version}`, "cmd/tool"), { recursive: true });
  mkdirSync(caller);
  writeFileSync(join(cache, `${module}@${version}`, "go.mod"), `module ${module}\n\ngo 1.22\n`);
  writeFileSync(
    join(cache, `${module}@${version}`, "cmd/tool/main.go"),
    `package main

import (
  "fmt"
  "os"
  "runtime/debug"
  "strings"
)

func main() {
  info, ok := debug.ReadBuildInfo()
  if !ok { panic("missing build info") }
  cwd, err := os.Getwd()
  if err != nil { panic(err) }
  fmt.Println(os.Args[0])
  fmt.Printf("%s|%s|%s\\n", info.Main.Version, cwd, strings.Join(os.Args[1:], " "))
  if os.Getenv("FAIL_TOOL") == "1" { os.Exit(23) }
}
`,
  );

  for (const status of [0, 23]) {
    const result = spawnSync(
      "bash",
      [resolve("scripts/run-cached-go-tool.sh"), module, packageName, version, "generate", "--flag"],
      {
        cwd: caller,
        encoding: "utf8",
        env: {
          ...process.env,
          GOMODCACHE: cache,
          GOPROXY: "off",
          GOSUMDB: "off",
          FAIL_TOOL: status === 0 ? "0" : "1",
        },
      },
    );
    assert.equal(result.status, status, result.stderr);
    const [executable, ...output] = result.stdout.split("\n");
    assert.equal(output.join("\n"), `${version}|${realpathSync(caller)}|generate --flag\n`);
    assert.equal(existsSync(dirname(executable)), false, "temporary Go build directory leaked");
  }
});

test("uncached Go tools use reachable proxy and checksum mirrors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "uncached-go-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeRoot = join(root, "goroot");
  const fakeBin = join(root, "bin");
  const cache = join(root, "gomodcache");
  const caller = join(root, "caller");
  const log = join(root, "go.log");
  mkdirSync(join(fakeRoot, "bin"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(cache);
  mkdirSync(caller);
  const fakeGo = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = env ] && [ "$2" = GOROOT ]; then printf '%s\\n' "$FAKE_GOROOT"; exit 0; fi
if [ "$1" = env ] && [ "$2" = GOMODCACHE ]; then printf '%s\\n' "$FAKE_GOMODCACHE"; exit 0; fi
if [ "$1" = run ]; then printf '%s|%s|%s\\n' "$GOPROXY" "$GOSUMDB" "$*" > "$TOOL_LOG"; exit 0; fi
exit 1
`;
  for (const path of [join(fakeBin, "go"), join(fakeRoot, "bin/go")]) {
    writeFileSync(path, fakeGo);
    chmodSync(path, 0o755);
  }
  const env = { ...process.env };
  delete env.GOPROXY;
  delete env.GOSUMDB;
  Object.assign(env, {
    PATH: `${fakeBin}:${process.env.PATH}`,
    FAKE_GOROOT: fakeRoot,
    FAKE_GOMODCACHE: cache,
    TOOL_LOG: log,
  });
  const result = spawnSync(
    "bash",
    [resolve("scripts/run-cached-go-tool.sh"), "example.com/tool", "example.com/tool/cmd/tool", "v1.2.3"],
    { cwd: caller, encoding: "utf8", env },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(log, "utf8"),
    "https://goproxy.cn,https://proxy.golang.org,direct|sum.golang.org https://sum.golang.google.cn|run example.com/tool/cmd/tool@v1.2.3\n",
  );
});
