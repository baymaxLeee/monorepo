import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { test } from "vitest";

import { buildShared } from "../config/mf-shared.mjs";
import { frontendRoot } from "../config/rspack.mjs";

test("build resources retain the frontend root after package consolidation", () => {
  const expected = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  assert.equal(frontendRoot, expected);
});

test("only the platform host provides cross-app state, auth and events", () => {
  assert.deepEqual(buildShared("host")["@repo/shared/platform"], { singleton: true, requiredVersion: false });
  assert.deepEqual(buildShared("remote")["@repo/shared/platform"], {
    singleton: true,
    requiredVersion: false,
    import: false,
  });
  assert.equal(buildShared("remote")["@repo/shared/desktop"], undefined);
});

test("module federation consumers still share the runtime package root", () => {
  assert.deepEqual(buildShared("host")["@repo/shared"], {
    singleton: true,
    requiredVersion: false,
  });
  assert.equal(buildShared("remote")["@repo/shared"].import, false);
});

test("remotes publish to the platform toast manager without sharing the component library", () => {
  const manager = "@repo/design-system/utils/toast-manager";
  assert.deepEqual(buildShared("host")[manager], { singleton: true, requiredVersion: false });
  assert.deepEqual(buildShared("remote")[manager], { singleton: true, requiredVersion: false, import: false });
  assert.equal(buildShared("host")["@repo/design-system"], undefined);
  assert.equal(buildShared("remote")["@repo/design-system"], undefined);
});

test("editor remotes share the module that registers the gap cursor selection", () => {
  assert.equal(buildShared("remote")["prosemirror-gapcursor"]?.singleton, true);
});
