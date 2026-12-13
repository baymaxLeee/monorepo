import assert from "node:assert/strict";
import test from "node:test";

import { planSnapshotSchema, updatePlanArgs } from "../../protocol/generated/chat-ui.js";
import { isToolOutcome } from "../core/outcome.js";
import { createPlanningToolManifests } from "./plan.js";

test("update_plan preserves one explicit publication batch per step in the committed outcome", async () => {
  const input = {
    plan: [
      { step: "整理数据", status: "completed", deliverable: null },
      { step: "出两张图", status: "in_progress", deliverable: "image" },
      { step: "生成视频", status: "pending", deliverable: "video" },
      { step: "发布报告", status: "pending", deliverable: "artifact" },
      { step: "核对链接", status: "pending" },
    ],
  };
  const [manifest] = createPlanningToolManifests();
  const args = updatePlanArgs.parse(input);
  const output = await manifest!.tool!.execute!(args, { toolCallId: "plan", messages: [], context: {} });
  assert.ok(isToolOutcome(output) && output.status === "completed");
  assert.deepEqual(output.data, input);
  assert.equal(updatePlanArgs.safeParse({ plan: [{ ...input.plan[0], deliverable: "other" }] }).success, false);
  const cancelled = { plan: [{ ...input.plan[1], status: "cancelled" }] };
  assert.equal(updatePlanArgs.safeParse(cancelled).success, false);
  assert.deepEqual(planSnapshotSchema.parse(cancelled), cancelled);
});
