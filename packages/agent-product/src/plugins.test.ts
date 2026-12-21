import assert from "node:assert/strict";
import test from "node:test";

import {
  definePlugin,
  PluginManager,
  resolveTurnPluginSnapshot,
  toPersistedTurnPluginSnapshot,
  createPluginSnapshot,
} from "@repo/agent-plugins";
import resources from "@repo/agent-product/resources";
import { browserExtension } from "@repo/browser";
import { fixture } from "@repo/browser/testing";
import { buildAgentToolRouter, emptySessionView } from "@repo/runtime-core";
import { ModelCatalog } from "@repo/runtime-core/testing";

import { browser } from "./plugins.js";

test("editing an inspection changes its package revision, never browser tools or approvals", async () => {
  const next = definePlugin(
    {
      ...resources.bundled.browser,
      skills: resources.bundled.browser.skills!.map((skill) => ({
        ...skill,
        body: skill.body + "\\nReview all labels.",
      })),
    },
    browserExtension,
  );
  assert.notEqual(browser.inventory.skills[0]!.sha256, next.inventory.skills[0]!.sha256);
  assert.notEqual(browser.manifest.digest, next.manifest.digest);
  const frozen = toPersistedTurnPluginSnapshot(createPluginSnapshot([browser]));
  await assert.rejects(
    resolveTurnPluginSnapshot(frozen, async () => createPluginSnapshot([next])),
    /插件配置已变更/,
  );
  const f = await fixture();
  await using scope = f.resources;
  async function catalog(plugin: typeof browser) {
    const loaded = await new PluginManager().load(createPluginSnapshot([plugin]), {
      extensions: [plugin.mount(f.sandbox)],
    });
    scope.defer(loaded.dispose);
    const model = new ModelCatalog(buildAgentToolRouter(loaded.manifests));
    return {
      tools: loaded.manifests.map(({ name, policy }) => [name, policy.pluginApprovalKey]),
      digest: (await model.project(emptySessionView())).digest,
    };
  }
  assert.deepEqual(await catalog(browser), await catalog(next));
  assert.ok(browser.inventory.clis.every((cli) => !cli.tool));
  assert.doesNotMatch(
    JSON.stringify([browserExtension.instructions, browserExtension.tools]),
    /i18n-inspect|漏翻|Language settings English|each confirmed issue/iu,
  );
});
