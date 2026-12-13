import assert from "node:assert/strict";
import test from "node:test";

import {
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  assertRecoveryBoundary,
  type ContextProjectionBinding,
} from "./checkpoint.js";

const binding: ContextProjectionBinding = {
  historyRevision: 7,
  historyDigest: "history",
  instructionDigest: "instructions",
  toolCatalogDigest: "tools",
  workspaceDigest: "workspace",
  compactorVersion: RUNTIME_CONTEXT_PROJECTION_VERSION,
  remoteBinding: "remote",
};

const expected = binding;

test("recovery context accepts only the exact non-secret generation", () => {
  assert.doesNotThrow(() => assertRecoveryBoundary(binding, expected));
  assert.doesNotThrow(() => assertRecoveryBoundary(binding, undefined));

  for (const [field, value] of [
    ["historyDigest", "wrong-history"],
    ["historyRevision", 6],
    ["instructionDigest", "changed-instructions"],
    ["toolCatalogDigest", "changed-tools"],
    ["workspaceDigest", "changed-workspace"],
    ["compactorVersion", "changed-compactor"],
    ["remoteBinding", "changed-remote"],
  ] as const) {
    assert.throws(
      () => assertRecoveryBoundary(binding, { ...expected, [field]: value }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "resume_generation_conflict",
      `${field} drift must fail before context projection resumes`,
    );
  }
});
