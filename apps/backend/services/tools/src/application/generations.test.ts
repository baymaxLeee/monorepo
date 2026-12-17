import assert from "node:assert/strict";
import test from "node:test";

import { createGenerations } from "./generations.js";

test("reference identity binds the caller, workspace, user and path", async () => {
  const ids = new Set<string>();
  const generations = createGenerations(
    {
      async createUploadSession({ intentId }) {
        ids.add(intentId);
        return { uploadSessionId: "id", uploadUrl: "url", completed: false };
      },
      async describeUploadSession() {
        assert.fail();
      },
      async describeRevision() {
        assert.fail();
      },
    },
    {
      createTask: async () => assert.fail(),
      getTaskWatchSource: async () => assert.fail(),
      waitForTaskCompletion: async () => assert.fail(),
      cancelTaskByOwner: async () => assert.fail(),
    },
    async () => assert.fail(),
  );
  const actor = { userId: "user", workspaceId: "space", tenantId: "tenant" };
  const scope = { callerService: "runtime", actor };
  const input = {
    ownerRef: "0".repeat(64),
    index: 0,
    path: "/workspace/a.png",
    filename: "a.png",
    mediaType: "image/png",
    sizeBytes: 1,
    sha256: "a".repeat(64),
  };
  await generations.prepare(scope, input);
  await generations.prepare(scope, input);
  await generations.prepare({ ...scope, callerService: "gateway" }, input);
  await generations.prepare({ ...scope, actor: { ...actor, workspaceId: "other" } }, input);
  await generations.prepare({ ...scope, actor: { ...actor, userId: "other" } }, input);
  await generations.prepare(scope, { ...input, path: "/workspace/b.png" });
  assert.equal(ids.size, 5);
});
