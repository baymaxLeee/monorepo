import { and, eq } from "drizzle-orm";

import { getDb } from "../infrastructure/persistence/index.js";
import { sessionSandboxWorkspaceCheckout } from "../infrastructure/persistence/schema.js";
import type { SessionFile } from "./session-files.js";

export interface WorkspaceAttempt {
  runId: string;
  attemptEpoch: string;
}

export type WorkspaceCheckoutFile = Pick<
  SessionFile,
  "workspace_path" | "id" | "path_generation" | "etag" | "sha256" | "size"
>;

export async function readWorkspaceCheckout(
  sessionId: string,
  scope: WorkspaceAttempt,
): Promise<WorkspaceCheckoutFile[]> {
  return getDb()
    .select({
      workspace_path: sessionSandboxWorkspaceCheckout.workspacePath,
      id: sessionSandboxWorkspaceCheckout.fileId,
      path_generation: sessionSandboxWorkspaceCheckout.pathGeneration,
      etag: sessionSandboxWorkspaceCheckout.etag,
      sha256: sessionSandboxWorkspaceCheckout.sha256,
      size: sessionSandboxWorkspaceCheckout.sizeBytes,
    })
    .from(sessionSandboxWorkspaceCheckout)
    .where(
      and(
        eq(sessionSandboxWorkspaceCheckout.sessionId, sessionId),
        eq(sessionSandboxWorkspaceCheckout.turnId, scope.runId),
        eq(sessionSandboxWorkspaceCheckout.attemptEpoch, BigInt(scope.attemptEpoch)),
      ),
    );
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export async function recordWorkspaceCheckout(
  sessionId: string,
  scope: WorkspaceAttempt,
  file: WorkspaceCheckoutFile,
  db: Transaction | ReturnType<typeof getDb> = getDb(),
) {
  const version = {
    fileId: file.id,
    pathGeneration: file.path_generation,
    etag: file.etag,
    sha256: file.sha256,
    sizeBytes: file.size,
  };
  await db
    .insert(sessionSandboxWorkspaceCheckout)
    .values({
      sessionId,
      turnId: scope.runId,
      attemptEpoch: BigInt(scope.attemptEpoch),
      workspacePath: file.workspace_path,
      ...version,
    })
    .onConflictDoUpdate({
      target: [
        sessionSandboxWorkspaceCheckout.sessionId,
        sessionSandboxWorkspaceCheckout.turnId,
        sessionSandboxWorkspaceCheckout.attemptEpoch,
        sessionSandboxWorkspaceCheckout.workspacePath,
      ],
      set: version,
    });
}
