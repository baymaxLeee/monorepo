import { createHash } from "node:crypto";

import {
  parseCheckpointState,
  type RuntimeContextCheckpoint,
  type RuntimeContextCheckpointBinding,
} from "@repo/agent-runtime";
import { and, asc, desc, eq } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionContextCheckpoints, sessionFiles } from "../../../infrastructure/persistence/schema.js";
import { delegationRootSessionId } from "../runs/delegation.js";

export async function workspaceContentDigest(sessionId: string) {
  const rootSessionId = await delegationRootSessionId(sessionId);
  const workspaceRows = await getDb()
    .select({
      path: sessionFiles.workspacePath,
      pathGeneration: sessionFiles.pathGeneration,
      contentGeneration: sessionFiles.contentGeneration,
      sha256: sessionFiles.sha256,
    })
    .from(sessionFiles)
    .where(and(eq(sessionFiles.sessionId, rootSessionId), eq(sessionFiles.workspaceState, "live")))
    .orderBy(asc(sessionFiles.workspacePath));
  return createHash("sha256")
    .update(
      JSON.stringify(
        workspaceRows.map((row) => [
          row.path,
          row.pathGeneration.toString(),
          row.contentGeneration.toString(),
          row.sha256,
        ]),
      ),
    )
    .digest("hex");
}

function storedCheckpointState(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.coveredThroughMessageId !== "string") return null;
  const state = parseCheckpointState(candidate.state);
  return state ? { coveredThroughMessageId: candidate.coveredThroughMessageId, state } : null;
}

export async function loadContextCheckpoint(
  sessionId: string,
): Promise<(RuntimeContextCheckpoint & RuntimeContextCheckpointBinding) | null> {
  const [stored] = await getDb()
    .select()
    .from(sessionContextCheckpoints)
    .where(eq(sessionContextCheckpoints.sessionId, sessionId))
    .orderBy(desc(sessionContextCheckpoints.revision))
    .limit(1);
  const storedCheckpoint = storedCheckpointState(stored?.stateJson);
  if (!stored || !storedCheckpoint) return null;
  if (stored.remoteBindingJson != null && typeof stored.remoteBindingJson !== "string")
    throw new Error("Invalid stored remote compaction binding");
  return {
    ...storedCheckpoint,
    revision: Number(stored.revision),
    sourceHistoryRevision: Number(stored.sourceHistoryRevision),
    sourceHistoryDigest: stored.sourceHistoryDigest,
    instructionDigest: stored.instructionDigest,
    toolCatalogDigest: stored.toolCatalogDigest,
    workspaceDigest: stored.workspaceDigest,
    compactorVersion: stored.compactorVersion,
    remoteBinding: stored.remoteBindingJson ?? null,
  };
}
