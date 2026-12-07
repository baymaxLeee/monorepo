import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("cached protoc executes from the caller directory without downloading", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cached-protoc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const caller = join(root, "caller");
  const log = join(root, "protoc.log");
  const protoc = join(
    cache,
    "36.2",
    `${process.platform === "darwin" ? "Darwin" : "Linux"}-${process.arch === "arm64" ? "arm64" : "x86_64"}`,
    "protoc",
  );
  mkdirSync(join(protoc, ".."), { recursive: true });
  mkdirSync(caller);
  writeFileSync(protoc, `#!/usr/bin/env bash\nprintf '%s|%s\\n' "$PWD" "$*" > "$PROTOC_LOG"\n`);
  chmodSync(protoc, 0o755);

  const result = spawnSync("bash", [resolve("scripts/run-cached-protoc.sh"), "--version"], {
    cwd: caller,
    encoding: "utf8",
    env: { ...process.env, PROTOC_CACHE_DIR: cache, PROTOC_LOG: log },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, "utf8"), `${realpathSync(caller)}|--version\n`);
});

test("uncached protoc downloads, verifies, and caches the pinned archive", (t) => {
  const root = mkdtempSync(join(tmpdir(), "download-protoc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const caller = join(root, "caller");
  const fakeBin = join(root, "bin");
  const log = join(root, "download.log");
  mkdirSync(caller);
  mkdirSync(fakeBin);

  writeFileSync(
    join(fakeBin, "curl"),
    `#!/usr/bin/env bash\nset -euo pipefail\nwhile [ "$1" != -o ]; do shift; done\noutput="$2"\nprintf archive > "$output"\nprintf '%s\\n' "${"$*"}" > "$DOWNLOAD_LOG"\n`,
  );
  writeFileSync(join(fakeBin, "shasum"), "#!/usr/bin/env bash\ncat >/dev/null\n");
  writeFileSync(
    join(fakeBin, "unzip"),
    `#!/usr/bin/env bash\nset -euo pipefail\nwhile [ "$1" != -d ]; do shift; done\ndestination="$2"\nmkdir -p "$destination/bin"\ncat > "$destination/bin/protoc" <<'TOOL'\n#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "$PROTOC_LOG"\nTOOL\nchmod +x "$destination/bin/protoc"\n`,
  );
  for (const command of ["curl", "shasum", "unzip"]) chmodSync(join(fakeBin, command), 0o755);

  const result = spawnSync("bash", [resolve("scripts/run-cached-protoc.sh"), "--descriptor_set_in=input.bin"], {
    cwd: caller,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      PROTOC_CACHE_DIR: cache,
      PROTOC_DOWNLOAD_BASE_URL: "https://mirror.example/protoc",
      PROTOC_LOG: log,
      DOWNLOAD_LOG: join(root, "curl.log"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, "utf8"), "--descriptor_set_in=input.bin\n");
  assert.match(readFileSync(join(root, "curl.log"), "utf8"), /https:\/\/mirror\.example\/protoc\/protoc-36\.2-/);
});
