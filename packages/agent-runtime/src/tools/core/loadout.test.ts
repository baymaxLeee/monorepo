import assert from "node:assert/strict";
import test from "node:test";

import { emptySessionView } from "../../protocol/session-projection/fold.js";
import { createMediaToolManifests } from "../media/media.js";
import { buildAgentToolRouter } from "./catalog.js";
import { projectModelCatalog } from "./loadout.js";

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
  const frozen = await projectModelCatalog(router, state, 5);
  const next = await projectModelCatalog(router, state);
  assert.ok(!frozen.tools.generate_video);
  assert.deepEqual(next.toolOrder.slice(-2), ["generate_video", "generate_images"]);
  assert.notEqual(next.digest, frozen.digest);
});
