import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  assert.doesNotMatch(reset, /scripts\/(?:wait-for-postgres|workflow-postgres-bootstrap|db-bootstrap)\.sh/);
  assert.doesNotMatch(reset, /docker\s+(?:image|system)\s+prune|docker\s+rmi|--rmi/);
  assert.match(justfile, /reset target remote="":\n\s+@\.\/scripts\/reset\.sh "\$1" "\$2"/);
  assert.doesNotMatch(justfile, /reset-application-data:/);
  assert.doesNotMatch(justfile, /reset-demo-data:/);
});

test("local database bootstrap normalizes hyphenated service names everywhere", () => {
  const bootstrap = readFileSync(resolve(root, "scripts/db-bootstrap.sh"), "utf8");
  const normalizations = bootstrap.match(/tr '-' '_'/g) ?? [];
  assert.equal(normalizations.length, 2, "reset and migration loops must resolve the same database identity");
  assert.match(bootstrap, /db="\$\(printf '%s' "\$service" \| tr '-' '_'\)"/);
});
