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

test("uncached protoc cleans up its staging directory on download failure and before execution", (t) => {
  const root = mkdtempSync(join(tmpdir(), "download-protoc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const caller = join(root, "caller");
  const fakeBin = join(root, "bin");
  mkdirSync(caller);
  mkdirSync(fakeBin);

  writeFileSync(
    join(fakeBin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
while [ "$1" != -o ]; do shift; done
printf archive > "$2"
printf '%s\\n' "$2" "$3" > "$DOWNLOAD_LOG"
if [ "$FAIL_AT" = download ]; then exit 17; fi
`,
  );
  writeFileSync(join(fakeBin, "shasum"), "#!/usr/bin/env bash\ncat >/dev/null\n");
  writeFileSync(
    join(fakeBin, "unzip"),
    `#!/usr/bin/env bash
set -euo pipefail
while [ "$1" != -d ]; do shift; done
destination="$2"
mkdir -p "$destination/bin"
cat > "$destination/bin/protoc" <<'TOOL'
#!/usr/bin/env bash
read -r archive < "$DOWNLOAD_LOG"
if [ -d "$(dirname "$archive")" ]; then exit 99; fi
printf '%s\\n' "$*"
if [ "$FAIL_AT" = compiler ]; then exit 23; fi
TOOL
chmod +x "$destination/bin/protoc"
`,
  );
  for (const command of ["curl", "shasum", "unzip"]) chmodSync(join(fakeBin, command), 0o755);

  for (const [failAt, status] of [
    ["download", 17],
    ["compiler", 23],
    ["none", 0],
  ]) {
    const download = join(root, `curl-${failAt}.log`);
    const result = spawnSync("bash", [resolve("scripts/run-cached-protoc.sh"), "--descriptor_set_in=input.bin"], {
      cwd: caller,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PROTOC_CACHE_DIR: join(cache, failAt),
        PROTOC_DOWNLOAD_BASE_URL: "https://mirror.example/protoc",
        DOWNLOAD_LOG: download,
        FAIL_AT: failAt,
      },
    });
    const [archive, url] = readFileSync(download, "utf8").split("\n");
    assert.match(url, /https:\/\/mirror\.example\/protoc\/protoc-36\.2-/);
    assert.equal(existsSync(dirname(archive)), false, "temporary protoc staging directory leaked");
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, failAt === "download" ? "" : "--descriptor_set_in=input.bin\n");
  }
});
