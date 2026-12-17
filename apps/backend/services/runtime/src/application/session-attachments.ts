import { createHash } from "node:crypto";

import { ConflictError, NotFoundError, RequestError } from "./errors.js";
import { publishSessionFile } from "./session-files.js";
import { getSessionRecord } from "./session-runtime.js";
import { ATTACHMENT_ROOT, isValidWorkspacePath } from "./workspace-paths.js";

const attachmentIntentNamespace = "session-attachment";

export interface AttachmentStore {
  create(input: { intentId: string; filename: string; mediaType: string; sizeBytes: number }): Promise<{
    uploadSessionId: string;
    uploadUrl: string;
    completed: boolean;
  }>;
  inspect(
    uploadSessionId: string,
  ): Promise<{ intentId: string; filename: string; completed: boolean; assetId?: string; revisionId?: string }>;
  revision(
    assetId: string,
    revisionId: string,
  ): Promise<{
    assetId: string;
    revisionId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
  }>;
}

function intentId(sessionId: string, clientRef: string) {
  return createHash("sha256")
    .update(JSON.stringify([attachmentIntentNamespace, sessionId, clientRef]))
    .digest("hex");
}

export async function prepareSessionAttachment(
  storage: AttachmentStore,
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
  const upload = await storage.create({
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

export async function completeSessionAttachment(
  storage: AttachmentStore,
  sessionId: string,
  input: {
    client_ref: string;
    upload_id: string;
  },
) {
  await getSessionRecord(sessionId);
  const key = intentId(sessionId, input.client_ref);
  const upload = await storage.inspect(input.upload_id);
  if (upload.intentId !== key) {
    throw new NotFoundError("attachment upload does not belong to this session");
  }
  if (!upload.completed || !upload.assetId || !upload.revisionId) {
    throw new ConflictError("attachment upload is incomplete");
  }
  const revision = await storage.revision(upload.assetId, upload.revisionId);
  return publishSessionFile({
    sessionId,
    ...revision,
    title: revision.filename,
    workspacePath: ATTACHMENT_ROOT + input.upload_id + "/" + upload.filename,
    writerType: "user",
    writerId: key,
    idempotencyKey: key,
  });
}
