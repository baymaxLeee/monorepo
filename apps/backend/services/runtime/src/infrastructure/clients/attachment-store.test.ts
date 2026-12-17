import assert from "node:assert/strict";
import test from "node:test";

import { InnerApiError } from "@backend/inner-api/client";
import { StorageClient } from "@backend/platform-node/storage";

import { attachmentStorage } from "./attachments.js";

test("attachment failures do not disclose another owner's uploads", async (t) => {
  for (const [code, statusCode] of [
    [3, 400],
    [5, 404],
    [7, 404],
    [6, 409],
    [9, 409],
  ] as const) {
    const inspect = t.mock.method(StorageClient.prototype, "describeUploadSession", async () => {
      throw new InnerApiError(code, "sensitive metadata");
    });
    await assert.rejects(attachmentStorage.describeUploadSession({ uploadSessionId: "upload" }), {
      statusCode,
      ...(statusCode === 404 ? { message: "attachment upload not found" } : {}),
    });
    inspect.mock.restore();
  }
});
