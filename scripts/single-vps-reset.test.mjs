import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("Single-VPS exposes one full-volume reset and no Admin/IAM preservation path", () => {
  const reset = readFileSync(resolve(root, "infra/single-vps/reset-application-data.sh"), "utf8");
  const deploy = readFileSync(resolve(root, "infra/single-vps/deploy.sh"), "utf8");
  const workflow = readFileSync(resolve(root, ".github/workflows/deploy-single-vps.yml"), "utf8");
  const runbook = readFileSync(resolve(root, "infra/single-vps/README.md"), "utf8");
  const combined = [reset, deploy, workflow, runbook].join("\n");

  assert.match(reset, /down -v --remove-orphans/);
  assert.doesNotMatch(reset, /docker\s+(?:image|system)\s+prune|docker\s+rmi|--rmi/);
  assert.match(deploy, /RESET_DATA/);
  assert.match(deploy, /--include='secrets\.sops\.env'/);
  assert.match(deploy, /--include='ai-gateway\.secrets\.sops\.env'/);
  assert.match(deploy, /for secrets_file in secrets\.sops\.env ai-gateway\.secrets\.sops\.env/);
  assert.match(workflow, /reset_data:/);
  assert.doesNotMatch(combined, /RESET_APPLICATION_DATA|reset_application_data/);
  assert.doesNotMatch(combined, /preserv(?:e|es|ing).*(?:Admin|IAM)/i);
});
