import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("cached Go tools build offline and execute from the caller directory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cached-go-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeRoot = join(root, "goroot");
  const fakeBin = join(root, "bin");
  const cache = join(root, "gomodcache");
  const caller = join(root, "caller");
  const module = "example.com/tool";
  const packageName = `${module}/cmd/tool`;
  const version = "v1.2.3";
  const log = join(root, "tool.log");
  mkdirSync(join(fakeRoot, "bin"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(cache, `${module}@${version}`, "cmd/tool"), { recursive: true });
  mkdirSync(caller);

  const fakeGo = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = env ] && [ "$2" = GOROOT ]; then printf '%s\\n' "$FAKE_GOROOT"; exit 0; fi
if [ "$1" = env ] && [ "$2" = GOMODCACHE ]; then printf '%s\\n' "$FAKE_GOMODCACHE"; exit 0; fi
if [ "$1" = build ]; then
  shift
  test "$1" = -o
  output="$2"
  cat > "$output" <<'TOOL'
#!/usr/bin/env bash
printf '%s|%s\\n' "$PWD" "$*" > "$TOOL_LOG"
TOOL
  chmod +x "$output"
  exit 0
fi
echo "unexpected go invocation: $*" >&2
exit 1
`;
  for (const path of [join(fakeBin, "go"), join(fakeRoot, "bin/go")]) {
    writeFileSync(path, fakeGo);
    chmodSync(path, 0o755);
  }

  const result = spawnSync(
    "bash",
    [resolve("scripts/run-cached-go-tool.sh"), module, packageName, version, "generate", "--flag"],
    {
      cwd: caller,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_GOROOT: fakeRoot,
        FAKE_GOMODCACHE: cache,
        TOOL_LOG: log,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, "utf8"), `${realpathSync(caller)}|generate --flag\n`);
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
