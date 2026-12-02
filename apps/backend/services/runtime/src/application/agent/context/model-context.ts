import { createHash } from "node:crypto";

import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  RUNTIME_CONTEXT_PROJECTION_VERSION,
  projectRuntimeContext,
  parseCheckpointState,
  type RuntimeContextCheckpointWrite,
  type RuntimeTokenUsage,
} from "@repo/agent-runtime";
import type { ToolSet, UIMessage } from "ai";
import { and, asc, eq } from "drizzle-orm";

import type { LanguageProviderSnapshot } from "#runtime/provider-model";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { contextCheckpoints, threadFiles } from "../../../infrastructure/persistence/schema.js";
import { ConflictError } from "../../errors.js";
import { withRunLease, type RunLeaseToken, type RuntimeTransaction } from "../runs/repository.js";
import { transformFilePartsForModel } from "./model-files.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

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

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  return value;
}

function messageDigest(messages: AnyUIMessage[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(messages)))
    .digest("hex");
}

async function saveCheckpoint(
  db: RuntimeTransaction,
  sessionId: string,
  binding: ContextProjectionBinding,
  checkpoint: RuntimeContextCheckpointWrite,
): Promise<void> {
  const now = new Date();
  if (checkpoint.expectedRevision != null) {
    const updated = await db
      .update(contextCheckpoints)
      .set({
        revision: BigInt(checkpoint.expectedRevision + 1),
        coveredItemId: checkpoint.coveredThroughMessageId,
        summary: "summary" in checkpoint.state ? checkpoint.state.summary : "",
        stateJson: checkpoint.state as unknown as Record<string, unknown>,
        sourceHistoryRevision: BigInt(binding.historyRevision),
        sourceHistoryDigest: binding.historyDigest,
        instructionDigest: binding.instructionDigest,
        toolCatalogDigest: binding.toolCatalogDigest,
        workspaceDigest: binding.workspaceDigest,
        compactorVersion: binding.compactorVersion,
        remoteBinding: binding.remoteBinding,
        estimatedTokens: checkpoint.estimatedTokens,
        updatedAt: now,
      })
      .where(
        and(
          eq(contextCheckpoints.threadId, sessionId),
          eq(contextCheckpoints.revision, BigInt(checkpoint.expectedRevision)),
        ),
      )
      .returning({ revision: contextCheckpoints.revision });
    if (updated.length !== 1) throw new Error("session context checkpoint revision conflict");
    return;
  }
  await db.insert(contextCheckpoints).values({
    threadId: sessionId,
    revision: 1n,
    coveredItemId: checkpoint.coveredThroughMessageId,
    summary: "summary" in checkpoint.state ? checkpoint.state.summary : "",
    stateJson: checkpoint.state as unknown as Record<string, unknown>,
    sourceHistoryRevision: BigInt(binding.historyRevision),
    sourceHistoryDigest: binding.historyDigest,
    instructionDigest: binding.instructionDigest,
    toolCatalogDigest: binding.toolCatalogDigest,
    workspaceDigest: binding.workspaceDigest,
    compactorVersion: binding.compactorVersion,
    remoteBinding: binding.remoteBinding,
    estimatedTokens: checkpoint.estimatedTokens,
    createdAt: now,
    updatedAt: now,
  });
}

export async function projectModelContext(input: {
  owner: RunLeaseToken;
  sessionId: string;
  provider: LanguageProviderSnapshot & { supportsImageInput: boolean };
  compactionModel: LanguageModelV4;
  historyRevision: number;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  abortSignal: AbortSignal;
  previousUsage?: Parameters<typeof projectRuntimeContext>[0]["previousUsage"];
  remoteCompaction?: Parameters<typeof projectRuntimeContext>[0]["remoteCompaction"];
  instructions?: Parameters<typeof projectRuntimeContext>[0]["instructions"];
  messages: AnyUIMessage[];
  tools: ToolSet;
  onCompactionUsage?: (usage: RuntimeTokenUsage) => void;
  compactionRetry?: Parameters<typeof projectRuntimeContext>[0]["compactionRetry"];
  onContextUsage?: Parameters<typeof projectRuntimeContext>[0]["onContextUsage"];
  onCompaction?: Parameters<typeof projectRuntimeContext>[0]["onCompaction"];
  expectedGeneration?: ExpectedContextGeneration;
  currentInstructionDigest?: () => string;
}) {
  const workspaceRows = await getDb()
    .select({
      path: threadFiles.workspacePath,
      pathGeneration: threadFiles.pathGeneration,
      contentGeneration: threadFiles.contentGeneration,
      sha256: threadFiles.sha256,
    })
    .from(threadFiles)
    .where(and(eq(threadFiles.threadId, input.sessionId), eq(threadFiles.workspaceState, "live")))
    .orderBy(asc(threadFiles.workspacePath));
  const workspaceDigest = createHash("sha256")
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
  const binding: ContextProjectionBinding = {
    historyRevision: input.historyRevision,
    historyDigest: input.historyDigest,
    instructionDigest: input.instructionDigest,
    toolCatalogDigest: input.toolCatalogDigest,
    workspaceDigest,
    compactorVersion: CONTEXT_COMPACTOR_VERSION,
    remoteBinding: input.remoteCompaction?.binding ?? null,
  };
  assertContextGeneration(binding, input.expectedGeneration);
  const [stored] = await getDb()
    .select()
    .from(contextCheckpoints)
    .where(eq(contextCheckpoints.threadId, input.sessionId));
  const state = parseCheckpointState(stored?.stateJson);
  const storedCoveredIndex = stored ? input.messages.findIndex((message) => message.id === stored.coveredItemId) : -1;
  const storedHistoryDigest =
    storedCoveredIndex >= 0 ? messageDigest(input.messages.slice(0, storedCoveredIndex + 1)) : null;
  const checkpoint =
    stored &&
    stored.coveredItemId &&
    state &&
    stored.sourceHistoryRevision <= BigInt(binding.historyRevision) &&
    stored.sourceHistoryDigest === storedHistoryDigest &&
    stored.instructionDigest === binding.instructionDigest &&
    stored.toolCatalogDigest === binding.toolCatalogDigest &&
    stored.workspaceDigest === binding.workspaceDigest &&
    stored.compactorVersion === binding.compactorVersion &&
    (stored.remoteBinding ?? null) === binding.remoteBinding
      ? {
          revision: Number(stored.revision),
          coveredThroughMessageId: stored.coveredItemId,
          state,
        }
      : null;
  const projected = await projectRuntimeContext({
    messages: input.messages,
    tools: input.tools,
    model: input.compactionModel,
    limits: input.provider,
    previousUsage: input.previousUsage,
    remoteCompaction: input.remoteCompaction,
    instructions: input.instructions,
    checkpoint,
    checkpointRevision: stored ? Number(stored.revision) : undefined,
    signal: input.abortSignal,
    onCompactionUsage: input.onCompactionUsage,
    compactionRetry: input.compactionRetry,
    onContextUsage: input.onContextUsage,
    onCompaction: input.onCompaction,
    saveCheckpoint: (next) => {
      const coveredIndex = input.messages.findIndex((message) => message.id === next.coveredThroughMessageId);
      if (coveredIndex < 0) throw new Error("context checkpoint is outside the selected journal history");
      const compacted = next.state.version === "step-compaction-v2" ? next.state.compacted : next.state;
      return withRunLease(input.owner, (tx) =>
        saveCheckpoint(
          tx,
          input.sessionId,
          {
            ...binding,
            instructionDigest: input.currentInstructionDigest?.() ?? binding.instructionDigest,
            remoteBinding: "binding" in compacted ? compacted.binding : null,
            historyDigest: messageDigest(input.messages.slice(0, coveredIndex + 1)),
          },
          next,
        ),
      );
    },
    prepareRecent: (messages) =>
      transformFilePartsForModel(messages, {
        sessionId: input.sessionId,
        supportsImageInput: input.provider.supportsImageInput,
        signal: input.abortSignal,
      }),
  });
  return { ...projected, binding, compacted: checkpoint !== null || projected.checkpointAdvanced };
}
