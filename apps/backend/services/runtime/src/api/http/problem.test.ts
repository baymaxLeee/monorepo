import assert from "node:assert/strict";
import test from "node:test";

import { ConflictError, MediaGenerationError } from "../../application/errors.js";
import { problemJson } from "./problem.js";

test("active Turn conflicts remain explicit HTTP conflicts", () => {
  assert.deepEqual(
    problemJson(new ConflictError("this session already has an active run", "active_run_exists", { run_id: "turn" })),
    {
      status: 409,
      body: {
        code: "active_run_exists",
        message: "this session already has an active run",
        details: { run_id: "turn" },
      },
    },
  );
});

test("media failures remain actionable at the Desktop relay boundary", () => {
  assert.deepEqual(problemJson(new MediaGenerationError("媒体模型端点暂时不可用，请检查模型配置或稍后重试")), {
    status: 502,
    body: {
      code: "media_generation_failed",
      message: "媒体模型端点暂时不可用，请检查模型配置或稍后重试",
      details: {},
    },
  });
});
