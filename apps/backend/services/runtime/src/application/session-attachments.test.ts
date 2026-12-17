import assert from "node:assert/strict";
import test from "node:test";

import { NotFoundError } from "./errors.js";
import { createSessionAttachments } from "./session-attachments.js";

test("an upload cannot be published from another session", async () => {
  let intentId = "";
  const app = createSessionAttachments({
    async getSessionRecord() {},
    async publish() {
      assert.fail("must not publish");
    },
    storage: {
      async createUploadSession(input) {
        intentId = input.intentId;
        return { uploadSessionId: "id", uploadUrl: "url", completed: false };
      },
      async describeUploadSession() {
        return {
          intentId,
          uploadSessionId: "id",
          filename: "a.txt",
          completed: true,
          assetId: "asset",
          revisionId: "rev",
        };
      },
      async describeRevision() {
        assert.fail("must not load revision");
      },
    },
  });
  const prepared = await app.prepareSessionAttachment("source", {
    client_ref: "file",
    filename: "a.txt",
    size_bytes: 1,
    media_type: "text/plain",
  });
  await assert.rejects(
    app.completeSessionAttachment("other", { client_ref: "file", upload_id: prepared.upload_id }),
    NotFoundError,
  );
});
