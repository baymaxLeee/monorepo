import { InnerApiError } from "@backend/inner-api/client";
import { UploadSessionState } from "@backend/inner-api/gen/storage/v1/storage";

import { ConflictError, NotFoundError, RequestError } from "../../application/errors.js";
import type { AttachmentStore } from "../../application/session-attachments.js";
import { storageClient } from "./storage.js";

function attachmentStorageError(error: unknown): never {
  if (error instanceof InnerApiError) {
    if (error.code === 3) throw new RequestError(error.message);
    if (error.code === 5 || error.code === 7) throw new NotFoundError("attachment upload not found");
    if (error.code === 6 || error.code === 9) throw new ConflictError(error.message);
  }
  throw error;
}

export const attachmentStore: AttachmentStore = {
  async create(input) {
    const { uploadSessionId, uploadUrl, state } = await storageClient()
      .createUploadSession(input)
      .catch(attachmentStorageError);
    return { uploadSessionId, uploadUrl, completed: state === UploadSessionState.UPLOAD_SESSION_STATE_COMPLETED };
  },
  async inspect(uploadSessionId) {
    const { intentId, filename, state, assetId, revisionId } = await storageClient()
      .describeUploadSession({ uploadSessionId })
      .catch(attachmentStorageError);
    return {
      intentId,
      filename,
      assetId,
      revisionId,
      completed: state === UploadSessionState.UPLOAD_SESSION_STATE_COMPLETED,
    };
  },
  revision(assetId, revisionId) {
    return storageClient().describeRevision({ assetId, revisionId }).catch(attachmentStorageError);
  },
};
