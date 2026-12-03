import { createHash } from "node:crypto";

import { RUNTIME_CONTEXT_PROJECTION_VERSION, parseCheckpointState } from "@repo/agent-runtime";
import { and, asc, desc, eq } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionContextCheckpoints, sessionFiles } from "../../../infrastructure/persistence/schema.js";
import { ConflictError } from "../../errors.js";
import { delegationRootSessionId } from "../runs/delegation.js";
export const CONTEXT_COMPACTOR_VERSION = RUNTIME_CONTEXT_PROJECTION_VERSION;

export interface ContextProjectionBinding {
  historyRevision: number;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  workspaceDigest: string;
  compactorVersion: string;
  remoteBinding: string | null;
}

export type ExpectedContextGeneration = Pick<
  ContextProjectionBinding,
  "instructionDigest" | "toolCatalogDigest" | "workspaceDigest" | "compactorVersion" | "remoteBinding"
>;

export function assertContextGeneration(
  binding: ContextProjectionBinding,
  expected: ExpectedContextGeneration | undefined,
): void {
  if (
    expected &&
    (binding.instructionDigest !== expected.instructionDigest ||
      binding.toolCatalogDigest !== expected.toolCatalogDigest ||
      binding.workspaceDigest !== expected.workspaceDigest ||
      binding.compactorVersion !== expected.compactorVersion ||
      binding.remoteBinding !== expected.remoteBinding)
  ) {
    throw new ConflictError(
      "turn recovery generation no longer matches its recovery boundary",
      "resume_generation_conflict",
    );
  }
}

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

export async function resolveContextProjectionBinding(input: {
  sessionId: string;
  historyRevision: number;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  remoteBinding?: string | null;
}): Promise<ContextProjectionBinding> {
  return {
    historyRevision: input.historyRevision,
    historyDigest: input.historyDigest,
    instructionDigest: input.instructionDigest,
    toolCatalogDigest: input.toolCatalogDigest,
    workspaceDigest: await workspaceContentDigest(input.sessionId),
    compactorVersion: CONTEXT_COMPACTOR_VERSION,
    remoteBinding: input.remoteBinding ?? null,
  };
}

function storedCheckpointState(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.coveredThroughMessageId !== "string") return null;
  const state = parseCheckpointState(candidate.state);
  return state ? { coveredThroughMessageId: candidate.coveredThroughMessageId, state } : null;
}

export async function loadContextCheckpoint(sessionId: string) {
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
