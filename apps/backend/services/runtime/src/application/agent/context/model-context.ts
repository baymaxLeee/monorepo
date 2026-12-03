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
import { and, asc, desc, eq } from "drizzle-orm";

import type { LanguageProviderSnapshot } from "#runtime/provider-model";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionContextCheckpoints, sessionFiles } from "../../../infrastructure/persistence/schema.js";
import { ConflictError } from "../../errors.js";
import { withRunLease, type RunLeaseToken, type RuntimeTransaction } from "../runs/physical.js";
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

export interface ContextCheckpointIdentity {
  contextChangeId: string;
  coveredTurnId: string | null;
}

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

export async function resolveContextProjectionBinding(input: {
  sessionId: string;
  historyRevision: number;
  historyDigest: string;
  instructionDigest: string;
  toolCatalogDigest: string;
  remoteBinding?: string | null;
}): Promise<ContextProjectionBinding> {
  const workspaceRows = await getDb()
    .select({
      path: sessionFiles.workspacePath,
      pathGeneration: sessionFiles.pathGeneration,
      contentGeneration: sessionFiles.contentGeneration,
      sha256: sessionFiles.sha256,
    })
    .from(sessionFiles)
    .where(and(eq(sessionFiles.sessionId, input.sessionId), eq(sessionFiles.workspaceState, "live")))
    .orderBy(asc(sessionFiles.workspacePath));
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
  return {
    historyRevision: input.historyRevision,
    historyDigest: input.historyDigest,
    instructionDigest: input.instructionDigest,
    toolCatalogDigest: input.toolCatalogDigest,
    workspaceDigest,
    compactorVersion: CONTEXT_COMPACTOR_VERSION,
    remoteBinding: input.remoteBinding ?? null,
  };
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

function checkpointStateJson(checkpoint: RuntimeContextCheckpointWrite): Record<string, unknown> {
  return {
    coveredThroughMessageId: checkpoint.coveredThroughMessageId,
    state: checkpoint.state,
  };
}

function storedCheckpointState(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.coveredThroughMessageId !== "string") return null;
  const state = parseCheckpointState(candidate.state);
  return state ? { coveredThroughMessageId: candidate.coveredThroughMessageId, state } : null;
}

async function saveCheckpoint(
  db: RuntimeTransaction,
  sessionId: string,
  identity: ContextCheckpointIdentity,
  binding: ContextProjectionBinding,
  checkpoint: RuntimeContextCheckpointWrite,
): Promise<void> {
  const now = new Date();
  if (checkpoint.expectedRevision != null) {
    const updated = await db
      .update(sessionContextCheckpoints)
      .set({
        revision: BigInt(checkpoint.expectedRevision + 1),
        contextChangeId: identity.contextChangeId,
        coveredTurnId: identity.coveredTurnId,
        stateJson: checkpointStateJson(checkpoint),
        sourceHistoryRevision: BigInt(binding.historyRevision),
        sourceHistoryDigest: binding.historyDigest,
        instructionDigest: binding.instructionDigest,
        toolCatalogDigest: binding.toolCatalogDigest,
        workspaceDigest: binding.workspaceDigest,
        compactorVersion: binding.compactorVersion,
        remoteBindingJson: binding.remoteBinding,
        estimatedTokens: checkpoint.estimatedTokens,
        createdAt: now,
      })
      .where(
        and(
          eq(sessionContextCheckpoints.sessionId, sessionId),
          eq(sessionContextCheckpoints.revision, BigInt(checkpoint.expectedRevision)),
        ),
      )
      .returning({ revision: sessionContextCheckpoints.revision });
    if (updated.length !== 1) throw new Error("session context checkpoint revision conflict");
    return;
  }
  await db.insert(sessionContextCheckpoints).values({
    sessionId,
    revision: 1n,
    contextChangeId: identity.contextChangeId,
    coveredTurnId: identity.coveredTurnId,
    stateJson: checkpointStateJson(checkpoint),
    sourceHistoryRevision: BigInt(binding.historyRevision),
    sourceHistoryDigest: binding.historyDigest,
    instructionDigest: binding.instructionDigest,
    toolCatalogDigest: binding.toolCatalogDigest,
    workspaceDigest: binding.workspaceDigest,
    compactorVersion: binding.compactorVersion,
    remoteBindingJson: binding.remoteBinding,
    estimatedTokens: checkpoint.estimatedTokens,
    createdAt: now,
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
  runCompactionModel: Parameters<typeof projectRuntimeContext>[0]["runCompactionModel"];
  onContextUsage?: Parameters<typeof projectRuntimeContext>[0]["onContextUsage"];
  onCompaction?: Parameters<typeof projectRuntimeContext>[0]["onCompaction"];
  stepCheckpoint?: Parameters<typeof projectRuntimeContext>[0]["stepCheckpoint"];
  resolveCheckpointIdentity: (
    coveredThroughMessageId: string,
  ) => ContextCheckpointIdentity | Promise<ContextCheckpointIdentity>;
  commitCheckpoint?: (input: {
    readonly checkpoint: RuntimeContextCheckpointWrite;
    readonly identity: ContextCheckpointIdentity;
    readonly binding: ContextProjectionBinding;
  }) => Promise<void>;
  expectedGeneration?: ExpectedContextGeneration;
  currentInstructionDigest?: () => string;
}) {
  const binding = await resolveContextProjectionBinding({
    sessionId: input.sessionId,
    historyRevision: input.historyRevision,
    historyDigest: input.historyDigest,
    instructionDigest: input.instructionDigest,
    toolCatalogDigest: input.toolCatalogDigest,
    remoteBinding: input.remoteCompaction?.binding ?? null,
  });
  assertContextGeneration(binding, input.expectedGeneration);
  const [stored] = await getDb()
    .select()
    .from(sessionContextCheckpoints)
    .where(eq(sessionContextCheckpoints.sessionId, input.sessionId))
    .orderBy(desc(sessionContextCheckpoints.revision))
    .limit(1);
  const storedCheckpoint = storedCheckpointState(stored?.stateJson);
  const storedCoveredIndex = storedCheckpoint
    ? input.messages.findIndex((message) => message.id === storedCheckpoint.coveredThroughMessageId)
    : -1;
  const storedHistoryDigest =
    storedCoveredIndex >= 0 ? messageDigest(input.messages.slice(0, storedCoveredIndex + 1)) : null;
  const storedRemoteBinding =
    stored?.remoteBindingJson == null
      ? null
      : typeof stored.remoteBindingJson === "string"
        ? stored.remoteBindingJson
        : undefined;
  const checkpoint =
    stored &&
    storedCheckpoint &&
    stored.sourceHistoryRevision <= BigInt(binding.historyRevision) &&
    stored.sourceHistoryDigest === storedHistoryDigest &&
    stored.instructionDigest === binding.instructionDigest &&
    stored.toolCatalogDigest === binding.toolCatalogDigest &&
    stored.workspaceDigest === binding.workspaceDigest &&
    stored.compactorVersion === binding.compactorVersion &&
    storedRemoteBinding !== undefined &&
    storedRemoteBinding === binding.remoteBinding
      ? {
          revision: Number(stored.revision),
          coveredThroughMessageId: storedCheckpoint.coveredThroughMessageId,
          state: storedCheckpoint.state,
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
    runCompactionModel: input.runCompactionModel,
    onContextUsage: input.onContextUsage,
    onCompaction: input.onCompaction,
    stepCheckpoint: input.stepCheckpoint,
    saveCheckpoint: async (next) => {
      const coveredIndex = input.messages.findIndex((message) => message.id === next.coveredThroughMessageId);
      if (coveredIndex < 0) throw new Error("context checkpoint is outside the selected journal history");
      const compacted = next.state.version === "step-compaction-v2" ? next.state.compacted : next.state;
      const identity = await input.resolveCheckpointIdentity(next.coveredThroughMessageId);
      const checkpointBinding = {
        ...binding,
        instructionDigest: input.currentInstructionDigest?.() ?? binding.instructionDigest,
        remoteBinding: "binding" in compacted ? compacted.binding : null,
        historyDigest: messageDigest(input.messages.slice(0, coveredIndex + 1)),
      };
      if (input.commitCheckpoint) {
        return input.commitCheckpoint({ checkpoint: next, identity, binding: checkpointBinding });
      }
      return withRunLease(input.owner, (tx) => saveCheckpoint(tx, input.sessionId, identity, checkpointBinding, next));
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
