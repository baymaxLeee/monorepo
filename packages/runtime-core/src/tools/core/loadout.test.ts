import assert from "node:assert/strict";
import test from "node:test";

import { emptySessionView } from "../../protocol/session-projection/fold.js";
import { createMediaToolManifests } from "../media/media.js";
import { buildAgentToolRouter } from "./catalog.js";
import { ModelCatalog } from "./loadout.js";

test("a recovery prefix freezes exposure before a later committed discovery", async () => {
  const view = emptySessionView();
  const router = buildAgentToolRouter(
    createMediaToolManifests({ generateImages: assert.fail, generateVideo: assert.fail }),
    [],
  );
  const turn = {
    turnId: "turn",
    status: "running",
    cause: { deliveryId: "d" },
    follows: null,
    introducedAt: 0,
    introducedIndex: 0,
  } as const;
  const call = {
    owner: { turnId: "turn" },
    capability: { name: "tool_search" },
    status: "settled",
    outcome: "completed",
    closedAt: 5,
    closedIndex: 0,
    output: { tools: [{ name: "generate_video" }, { name: "generate_images" }, { name: "generate_video" }] },
  } as const;
  const state = {
    ...view,
    position: 6,
    session: { ...view.session, latestTurnId: "turn" },
    turns: { turn },
    calls: { search: call },
  } as unknown as typeof view;
  const catalog = new ModelCatalog(router);
  const frozen = await catalog.project(state, 5);
  const next = await catalog.project(state);
  assert.ok(!frozen.tools.generate_video);
  assert.deepEqual(next.toolOrder.slice(-2), ["generate_video", "generate_images"]);
  assert.notEqual(next.digest, frozen.digest);
  assert.equal((await catalog.project(state, 5)).digest, frozen.digest);
});

test("one frozen catalog projects each schema once across parallel requests and unchanged steps", async () => {
  const router = buildAgentToolRouter(
    createMediaToolManifests({ generateImages: assert.fail, generateVideo: assert.fail }),
    [],
  );
  let reads = 0;
  const manifests = router.manifests.map((manifest) => ({
    ...manifest,
    tool:
      manifest.tool &&
      new Proxy(manifest.tool, {
        get(target, property, receiver) {
          if (property === "inputSchema") reads++;
          return Reflect.get(target, property, receiver);
        },
      }),
  }));
  const catalog = new ModelCatalog({ ...router, manifests });
  const first = await Promise.all(Array.from({ length: 8 }, () => catalog.project(emptySessionView())));
  assert.equal(reads, manifests.filter((m) => m.tool).length);
  assert.ok(first.every((projection) => projection === first[0]));
  assert.equal(await catalog.project(emptySessionView()), first[0]);
  const view = emptySessionView();
  const imported = {
    id: "history",
    role: "assistant",
    parts: [{ type: "tool", name: "tool_search", output: { tools: [{ name: "generate_images" }] } }],
  };
  const state = {
    ...view,
    position: 2,
    session: { ...view.session, latestTurnId: "t" },
    turns: { t: { turnId: "t", cause: { deliveryId: "d" }, follows: null } },
    deliveries: { d: { introducedAt: 1, introducedIndex: 0, history: [imported] } },
  } as unknown as typeof view;
  const [latest, earlier] = await Promise.all([catalog.project(state), catalog.project(state, 1)]);
  assert.ok(latest.tools.generate_images);
  assert.ok(!earlier.tools.generate_images);
  assert.equal(earlier.digest, first[0]!.digest);
  assert.notEqual(latest.digest, earlier.digest);
  assert.equal(reads, manifests.filter((m) => m.tool).length);
});
