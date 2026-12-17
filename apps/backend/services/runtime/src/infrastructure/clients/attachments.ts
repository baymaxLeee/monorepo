import { InnerApiError } from "@backend/inner-api/client";

import { ConflictError, NotFoundError, RequestError } from "../../application/errors.js";
import type { AttachmentStorage } from "../../application/session-attachments.js";
import { storageClient } from "./storage.js";

function attachmentStorageError(error: unknown): never {
  if (error instanceof InnerApiError) {
    if (error.code === 3) throw new RequestError(error.message);
    if (error.code === 5 || error.code === 7) throw new NotFoundError("attachment upload not found");
    if (error.code === 6 || error.code === 9) throw new ConflictError(error.message);
  }
  throw error;
}

export const attachmentStorage: AttachmentStorage = {
  createUploadSession: (input) => storageClient().createUploadSession(input).catch(attachmentStorageError),
  describeUploadSession: (input) => storageClient().describeUploadSession(input).catch(attachmentStorageError),
  describeRevision: (input) => storageClient().describeRevision(input).catch(attachmentStorageError),
};
