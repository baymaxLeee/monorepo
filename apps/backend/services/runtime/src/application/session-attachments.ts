import { createHash } from "node:crypto";

import { ConflictError, NotFoundError, RequestError } from "./errors.js";
import type { SessionFile } from "./session-file.js";
import { ATTACHMENT_ROOT, isValidWorkspacePath } from "./workspace-paths.js";

interface Upload {
  uploadSessionId: string;
  completed: boolean;
}
export interface AttachmentStorage {
  createUploadSession(input: {
    intentId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
  }): Promise<Upload & { uploadUrl: string }>;
  describeUploadSession(input: {
    uploadSessionId: string;
  }): Promise<Upload & { intentId: string; filename: string; assetId?: string; revisionId?: string }>;
  describeRevision(input: { assetId: string; revisionId: string }): Promise<{
    assetId: string;
    revisionId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
  }>;
}

const attachmentIntentNamespace = "session-attachment";
function intentId(sessionId: string, clientRef: string) {
  return createHash("sha256")
    .update(JSON.stringify([attachmentIntentNamespace, sessionId, clientRef]))
    .digest("hex");
}

export function createSessionAttachments({
  storage,
  getSessionRecord,
  publish,
}: {
  storage: AttachmentStorage;
  getSessionRecord(sessionId: string): Promise<unknown>;
  publish(input: {
    sessionId: string;
    assetId: string;
    revisionId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    title: string;
    workspacePath: string;
    writerType: "user";
    writerId: string;
    idempotencyKey: string;
  }): Promise<SessionFile>;
}) {
  async function prepareSessionAttachment(
    sessionId: string,
    input: {
      client_ref: string;
      filename: string;
      media_type: string;
      size_bytes: number;
    },
  ) {
    await getSessionRecord(sessionId);
    const filename = input.filename.normalize("NFC").trim();
    if (filename.includes("/") || !isValidWorkspacePath(ATTACHMENT_ROOT + filename))
      throw new RequestError("invalid attachment filename");
    const upload = await storage.createUploadSession({
      intentId: intentId(sessionId, input.client_ref),
      filename,
      mediaType: input.media_type,
      sizeBytes: input.size_bytes,
    });
    return {
      upload_id: upload.uploadSessionId,
      upload_url: upload.uploadUrl,
      completed: upload.completed,
    };
  }

  async function completeSessionAttachment(
    sessionId: string,
    input: {
      client_ref: string;
      upload_id: string;
    },
  ) {
    await getSessionRecord(sessionId);
    const key = intentId(sessionId, input.client_ref);
    const upload = await storage.describeUploadSession({ uploadSessionId: input.upload_id });
    if (upload.intentId !== key) {
      throw new NotFoundError("attachment upload does not belong to this session");
    }
    if (!upload.completed || !upload.assetId || !upload.revisionId) {
      throw new ConflictError("attachment upload is incomplete");
    }
    const revision = await storage.describeRevision({ assetId: upload.assetId, revisionId: upload.revisionId });
    return publish({
      sessionId,
      ...revision,
      title: revision.filename,
      workspacePath: ATTACHMENT_ROOT + upload.uploadSessionId + "/" + upload.filename,
      writerType: "user",
      writerId: key,
      idempotencyKey: key,
    });
  }

  return { prepareSessionAttachment, completeSessionAttachment };
}
export type SessionAttachments = ReturnType<typeof createSessionAttachments>;
