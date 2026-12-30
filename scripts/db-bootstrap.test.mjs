import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("Admin owns one app-registry seed used by local and Single-VPS bootstrap", () => {
  const seedPath = resolve(root, "apps/backend/services/admin/seed/apps.sql");
  const seed = readFileSync(seedPath, "utf8");
  const localBootstrap = readFileSync(resolve(root, "scripts/db-bootstrap.sh"), "utf8");
  const image = readFileSync(resolve(root, "infra/single-vps/Dockerfile.db-init"), "utf8");

  for (const app of ["admin", "chat", "canvas"]) {
    assert.match(seed, new RegExp(`\\('${app}',`));
    assert.match(seed, new RegExp(`/mfe-${app}/mf-manifest\\.json`));
  }
  assert.match(seed, /ON CONFLICT \(id\) DO UPDATE SET/);
  assert.match(localBootstrap, /ADMIN_SEED="\$SERVICES_DIR\/admin\/seed\/apps\.sql"/);
  assert.match(image, /COPY apps\/backend\/services\/admin\/seed\/apps\.sql \/seed\/admin\/apps\.sql/);
});

test("local application reset rebuilds every data owner from migrations and seeds", () => {
  const reset = readFileSync(resolve(root, "scripts/reset-application-data.sh"), "utf8");
  const justfile = readFileSync(resolve(root, "justfile"), "utf8");

  assert.doesNotMatch(reset, /preserv(?:e|ing).*\b(?:Admin|IAM|admin|iam)\b/);
  assert.match(reset, /down -v --remove-orphans/);
  assert.match(reset, /--profile observability --profile sandbox/);
  assert.match(reset, /just --justfile "\$ROOT\/Justfile" up/);
  assert.doesNotMatch(reset, /run --rm feedback-analytics-init/);
  assert.doesNotMatch(reset, /scripts\/db-bootstrap\.sh/);
  assert.doesNotMatch(reset, /docker\s+(?:image|system)\s+prune|docker\s+rmi|--rmi/);
  assert.match(justfile, /reset target remote="":\n\s+@\.\/scripts\/reset\.sh "\$1" "\$2"/);
  assert.doesNotMatch(justfile, /reset-application-data:/);
  assert.doesNotMatch(justfile, /reset-demo-data:/);
});

test("local startup waits, sets up Workflow and migrates once without dropping databases", (t) => {
  const cwd = mkdtempSync(resolve(tmpdir(), "bootstrap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["justfile", "scripts/db-bootstrap.sh"]) {
    cpSync(resolve(root, file), resolve(cwd, file));
  }
  const services = resolve(cwd, "apps/backend/services");
  mkdirSync(resolve(services, "tools"), { recursive: true });
  writeFileSync(resolve(services, "tools/.env"), "");
  mkdirSync(resolve(services, "ai-gateway/migrations/v1"), { recursive: true });
  writeFileSync(resolve(services, "ai-gateway/migrations/v1/schema.up.sql"), "");
  for (const [name, command] of Object.entries({
    docker: 'echo "$*" >> "$LOG"',
    pnpm: 'echo workflow >> "$LOG"; exit "$SETUP_STATUS"',
    "scripts/db-migrate.sh": 'echo "migrate $DATABASE_NAME" >> "$LOG"; exit 27',
  }))
    writeFileSync(resolve(cwd, name), "#!/bin/sh\n" + command + "\n", { mode: 0o755 });
  for (const recipe of ["up", "up-core"]) {
    for (const status of ["0", "42"]) {
      const log = resolve(cwd, recipe + status);
      const result = spawnSync("just", [recipe], {
        cwd,
        encoding: "utf8",
        env: {
          HOME: cwd,
          PATH: cwd + ":" + process.env.PATH,
          LOG: log,
          RESET_DEMO_DATA: "true",
          SETUP_STATUS: status,
        },
      });
      assert.equal(result.status, status === "0" ? 27 : 42, result.stderr);
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter((line) => !line.startsWith("compose ") && !line.startsWith("build "));
      assert.deepEqual(calls, [
        "exec monorepo-postgres pg_isready -U workflow --quiet",
        "workflow",
        ...(status === "0" ? ["migrate ai_gateway"] : []),
      ]);
    }
  }
});
