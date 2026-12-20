import { createHash } from "node:crypto";

import { workspaceMediaType } from "@repo/runtime-core";

import type { WorkspaceFinalizationSummary } from "../../../application/agent/runs/sandbox-reconciliation.js";
import { ConflictError } from "../../../application/errors.js";
import { isValidWorkspacePath } from "../../../application/workspace-paths.js";
import { sandboxClient } from "../../clients/sandbox.js";
import type { RuntimeSandboxAdapter } from "../../clients/sandbox.js";
import type { StorageClient } from "../../clients/storage.js";
import { storageClient } from "../../clients/storage.js";
import {
  deleteWorkspaceSessionFile,
  listSessionFiles,
  listPublishedChildFiles,
  publishSessionFile,
  saveSessionFile,
} from "../../persistence/session-files.js";
import { readWorkspaceCheckout } from "../../persistence/workspace-checkout.js";

export interface CloudWorkspaceScope {
  sessionId: string;
  runId: string;
  attemptEpoch: string;
  workspaceGeneration: string;
}

export interface CloudWorkspaceDependencies {
  sandbox: () => Pick<RuntimeSandboxAdapter, "snapshot" | "download">;
  asset: () => Pick<StorageClient, "upload" | "appendRevision" | "prepareClaim" | "activateClaim">;
  checkout: typeof readWorkspaceCheckout;
  files: typeof listSessionFiles;
  childFiles: typeof listPublishedChildFiles;
  publish: typeof publishSessionFile;
  update: typeof saveSessionFile;
  delete: typeof deleteWorkspaceSessionFile;
}

const defaults: CloudWorkspaceDependencies = {
  sandbox: sandboxClient,
  asset: storageClient,
  checkout: readWorkspaceCheckout,
  files: listSessionFiles,
  childFiles: listPublishedChildFiles,
  publish: publishSessionFile,
  update: saveSessionFile,
  delete: deleteWorkspaceSessionFile,
};

export function isMissingSandboxResourceError(error: unknown): boolean {
  if (!(error instanceof Error) || !("service" in error) || error.service !== "runtime-sandbox") return false;
  const body = "body" in error && error.body && typeof error.body === "object" ? error.body : null;
  return (
    "status" in error && error.status === 404 && body != null && "code" in body && body.code === "sandbox_not_found"
  );
}

export function workspaceFinalizationIsObsolete(error: unknown): boolean {
  const body =
    error instanceof Error && "body" in error && error.body && typeof error.body === "object" ? error.body : null;
  return (
    (error instanceof ConflictError && error.code === "workspace_writer_superseded") ||
    (error instanceof Error &&
      "service" in error &&
      error.service === "runtime-sandbox" &&
      "status" in error &&
      error.status === 409 &&
      body != null &&
      "code" in body &&
      body.code === "sandbox_scope_superseded") ||
    isMissingSandboxResourceError(error)
  );
}

function verifySnapshot(
  entry: { path: string; size: number; sha256: string },
  asset: { sizeBytes: number; sha256: string },
) {
  if (asset.sizeBytes !== entry.size || asset.sha256 !== entry.sha256) {
    throw new Error(`Storage content differs from the frozen workspace snapshot for ${entry.path}`);
  }
}

export async function persistCloudWorkspace(
  context: CloudWorkspaceScope,
  sandboxId: string,
  deps: CloudWorkspaceDependencies = defaults,
): Promise<WorkspaceFinalizationSummary> {
  const scope = {
    session_id: context.sessionId,
    run_id: context.runId,
    attempt_epoch: context.attemptEpoch,
    workspace_generation: context.workspaceGeneration,
  };
  const [snapshot, files] = await Promise.all([
    deps.sandbox().snapshot(sandboxId, scope),
    deps.checkout(context.sessionId, context),
  ]);
  const baseline = new Map(files.map((file) => [file.workspace_path, file]));
  const livePaths = new Set<string>();
  let published: Map<string, Awaited<ReturnType<typeof listSessionFiles>>[number]> | undefined;
  let children: typeof published;
  const summary: WorkspaceFinalizationSummary = {
    manifestSha256: createHash("sha256")
      .update(
        JSON.stringify(
          snapshot.files
            .map(({ path, size, sha256 }) => ({ path, size, sha256 }))
            .sort((left, right) => left.path.localeCompare(right.path)),
        ),
      )
      .digest("hex"),
    files: snapshot.files.length,
    bytes: snapshot.files.reduce((total, entry) => total + entry.size, 0),
    created: 0,
    updated: 0,
    deleted: 0,
  };

  for (const entry of snapshot.files) {
    const workspacePath = `/workspace/${entry.path}`;
    if (!isValidWorkspacePath(workspacePath) || workspacePath.startsWith("/workspace/sources/")) {
      throw new Error(`sandbox returned invalid business path ${workspacePath}`);
    }
    if (livePaths.has(workspacePath)) throw new Error(`sandbox snapshot repeated ${workspacePath}`);
    livePaths.add(workspacePath);
    const current = baseline.get(workspacePath);
    if (current?.sha256 === entry.sha256 && current.size === entry.size) continue;
    if (current) {
      const operationId = createHash("sha256")
        .update(`${context.runId}:workspace-update:${workspacePath}:${entry.sha256}`)
        .digest("hex");
      await deps.update(
        {
          sessionId: context.sessionId,
          fileId: current.id,
          expectedEtag: current.etag,
          contentSha256: entry.sha256,
          operationId,
          writerType: "agent",
          writerId: context.runId,
          sandboxAttempt: context,
          workspaceEffect: { id: operationId, producer: "workspace-finalizer" },
          workspacePath,
          expectedPathGeneration: current.path_generation,
        },
        async (idempotencyKey, file, claim) => {
          const storage = deps.asset();
          const claimInput = claim;
          await storage.prepareClaim({
            ...claimInput,
            assetId: file.asset_id,
            revisionId: file.revision_id,
            kind: "strong",
          });
          await storage.activateClaim(claimInput);
          const body = await deps.sandbox().download(sandboxId, scope, entry.path);
          try {
            const asset = await storage.appendRevision({
              assetId: file.asset_id,
              baseRevisionId: file.revision_id,
              ...claim,
              filename: file.filename,
              mediaType: file.mime_type,
              body,
              idempotencyKey,
            });
            verifySnapshot(entry, asset);
            return asset;
          } finally {
            if (!body.locked) await body.cancel().catch(() => {});
          }
        },
      );
      summary.updated += 1;
      continue;
    }

    // A worker can die between staging a durable provider file and recording its checkout.
    // Only a path present in this frozen snapshot is eligible for recovery.
    published ??= new Map((await deps.files(context)).map((file) => [file.workspace_path, file]));
    const existing = published.get(workspacePath);
    if (existing) {
      if (existing.sha256 === entry.sha256 && existing.size === entry.size) continue;
      throw new ConflictError(
        `Workspace path already contains a different published file: ${workspacePath}`,
        "workspace_path_conflict",
      );
    }

    // Delegated tools share this workspace. Reuse the exact bytes already
    // claimed by a child, with an independent claim for the root owner.
    children ??= new Map((await deps.childFiles(context.sessionId)).map((file) => [file.workspace_path, file]));
    const child = children.get(workspacePath);
    const reuse = child && child.sha256 === entry.sha256 && child.size === entry.size ? child : undefined;
    const filename = workspacePath.split("/").at(-1) ?? "file";
    const idempotencyKey = createHash("sha256")
      .update(`${context.runId}:workspace-create:${workspacePath}:${entry.sha256}`)
      .digest("hex");
    const body = reuse ? undefined : await deps.sandbox().download(sandboxId, scope, entry.path);
    try {
      const asset = reuse
        ? {
            assetId: reuse.asset_id,
            revisionId: reuse.revision_id,
            filename: reuse.filename,
            mediaType: reuse.mime_type,
            sizeBytes: reuse.size,
            sha256: reuse.sha256,
          }
        : await deps.asset().upload({
            filename,
            mediaType: workspaceMediaType(filename),
            category: "sandbox-workspace",
            body: body!,
            idempotencyKey,
          });
      verifySnapshot(entry, asset);
      await deps.publish({
        sessionId: context.sessionId,
        title: filename,
        assetId: asset.assetId,
        revisionId: asset.revisionId,
        filename: asset.filename,
        mediaType: asset.mediaType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        idempotencyKey,
        workspacePath,
        writerType: "agent",
        writerId: context.runId,
        sandboxAttempt: context,
        workspaceEffect: { id: idempotencyKey, producer: "workspace-finalizer" },
      });
      summary.created += 1;
    } finally {
      if (body && !body.locked) await body.cancel().catch(() => {});
    }
  }

  for (const [workspacePath, file] of baseline) {
    if (livePaths.has(workspacePath)) continue;
    const effectId = createHash("sha256")
      .update(`${context.runId}:workspace-delete:${workspacePath}:${file.sha256}:${file.path_generation}`)
      .digest("hex");
    await deps.delete({
      sessionId: context.sessionId,
      fileId: file.id,
      workspacePath,
      expectedPathGeneration: file.path_generation,
      expectedEtag: file.etag,
      writerId: context.runId,
      sandboxAttempt: context,
      workspaceEffect: { id: effectId, producer: "workspace-finalizer" },
    });
    summary.deleted += 1;
  }
  return summary;
}
