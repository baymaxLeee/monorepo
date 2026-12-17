import type { ContentEdit } from "../../../application/session-runtime.js";
import { storageClient } from "../../clients/storage.js";
import { saveSessionFile } from "../../persistence/session-files.js";
import { coordinateCloudWorkspaceUserEdit } from "./cloud-workspace-edit.js";
export function saveContent(
  sessionId: string,
  fileId: string,
  input: ContentEdit,
  bytes: Uint8Array,
  contentSha256: string,
) {
  return coordinateCloudWorkspaceUserEdit(
    {
      sessionId,
      fileId,
      expectedEtag: input.expectedEtag,
      operationId: input.operationId,
      content: bytes,
      signal: input.signal,
    },
    (sandboxAttempt) =>
      saveSessionFile(
        {
          sessionId,
          fileId,
          expectedEtag: input.expectedEtag,
          sandboxAttempt,
          contentSha256,
          operationId: input.operationId,
          writerType: "user",
          writerId: input.operationId,
        },
        async (idempotencyKey, file, claim) => {
          const client = storageClient();
          await client.prepareClaim({ ...claim, assetId: file.asset_id, revisionId: file.revision_id, kind: "strong" });
          await client.activateClaim(claim);
          return client.appendRevision({
            ...claim,
            assetId: file.asset_id,
            baseRevisionId: file.revision_id,
            filename: file.filename,
            mediaType: file.mime_type,
            body: bytes,
            contentLength: bytes.byteLength,
            idempotencyKey,
            signal: input.signal,
          });
        },
      ),
  );
}
export function mintDelivery(assetId: string, revisionId: string, maxDim?: number) {
  return storageClient().mintDelivery({ assetId, revisionId, maxDim });
}
