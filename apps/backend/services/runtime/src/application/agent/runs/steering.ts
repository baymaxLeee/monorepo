import { setTimeout as delay } from "node:timers/promises";

import type { RuntimeInputMode, RuntimeTurnInputStore } from "@repo/agent-runtime";
import { and, eq, gt, inArray, sql } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { threads, turnInputs, turnLeases, threadTurns } from "../../../infrastructure/persistence/schema.js";
import { ConflictError, NotFoundError } from "../../errors.js";
import { withRunLease, type RunLeaseToken } from "./repository.js";

export type AgentRunInputState = "accepted" | "dispatching" | "delivered" | "not_delivered" | "unconfirmed";
export interface AgentRunInputView {
  clientMessageId: string;
  runId: string;
  mode: RuntimeInputMode;
  text: string;
  state: AgentRunInputState;
  stepNumber: number | null;
  reason: string | null;
}

function view(row: typeof turnInputs.$inferSelect, turnStatus: string): AgentRunInputView {
  let state = row.state as AgentRunInputState;
  let reason = row.reason;
  // Older stream finalizers could leave outstanding rows on an already terminal Turn.
  if (["completed", "failed", "cancelled", "interrupted"].includes(turnStatus)) {
    if (state === "accepted") {
      state = "not_delivered";
      reason = turnStatus === "cancelled" ? "aborted" : "finished";
    } else if (state === "dispatching") {
      state = reason ? "not_delivered" : "unconfirmed";
      reason ??= "run ended before delivery was confirmed";
    }
  }
  return {
    clientMessageId: row.id,
    runId: row.turnId,
    mode: row.mode as RuntimeInputMode,
    text: row.text,
    state,
    stepNumber: row.stepNumber,
    reason,
  };
}

export async function acceptAgentRunInput(
  input: {
    sessionId: string;
    runId: string;
    clientMessageId: string;
    mode: RuntimeInputMode;
    text: string;
  },
  signal?: AbortSignal,
): Promise<AgentRunInputView> {
  const admit = () =>
    getDb().transaction(async (tx) => {
      const [session] = await tx
        .select({ id: threads.id })
        .from(threads)
        .where(eq(threads.id, input.sessionId))
        .for("update");
      if (!session) throw new NotFoundError("session not found");
      const [run] = await tx.select().from(threadTurns).where(eq(threadTurns.id, input.runId)).for("update");
      if (!run || run.threadId !== input.sessionId) {
        throw new NotFoundError("agent run not found");
      }
      const [existing] = await tx
        .select()
        .from(turnInputs)
        .where(and(eq(turnInputs.turnId, input.runId), eq(turnInputs.id, input.clientMessageId)));
      if (existing) {
        if (existing.threadId !== input.sessionId || existing.mode !== input.mode || existing.text !== input.text) {
          throw new ConflictError("run input id is already bound to different content", "run_input_id_conflict");
        }
        return view(existing, run.status);
      }
      const [lease] = await tx
        .select({ turnId: turnLeases.turnId, closed: turnLeases.inputBoundaryClosed })
        .from(turnLeases)
        .where(and(eq(turnLeases.threadId, input.sessionId), gt(turnLeases.expiresAt, new Date())))
        .for("update");
      if (run.status !== "waiting" && (run.status !== "running" || lease?.turnId !== input.runId)) {
        throw new ConflictError("agent run no longer accepts input", "agent_run_not_accepting_input");
      }
      if (run.status === "running" && lease?.closed) return null;
      const now = new Date();
      await tx.insert(turnInputs).values({
        turnId: input.runId,
        id: input.clientMessageId,
        threadId: input.sessionId,
        mode: input.mode,
        text: input.text,
        state: "accepted",
        createdAt: sql`clock_timestamp()`,
        updatedAt: now,
      });
      const [row] = await tx
        .select()
        .from(turnInputs)
        .where(and(eq(turnInputs.turnId, input.runId), eq(turnInputs.id, input.clientMessageId)));
      if (!row) throw new Error("run input admission was not persisted");
      return view(row, run.status);
    });
  // Only requests racing the SDK's handoff wait. Each retry uses a fresh
  // transaction and the same expected Turn and message id.
  for (;;) {
    signal?.throwIfAborted();
    const receipt = await admit();
    if (receipt) return receipt;
    await delay(25, undefined, { signal });
  }
}

export async function getAgentRunInput(input: {
  sessionId: string;
  runId: string;
  clientMessageId: string;
}): Promise<AgentRunInputView> {
  const [row] = await getDb()
    .select({ input: turnInputs, turnStatus: threadTurns.status })
    .from(turnInputs)
    .innerJoin(threadTurns, eq(threadTurns.id, turnInputs.turnId))
    .where(
      and(
        eq(turnInputs.turnId, input.runId),
        eq(turnInputs.id, input.clientMessageId),
        eq(turnInputs.threadId, input.sessionId),
      ),
    );
  if (!row) throw new NotFoundError("run input not found");
  return view(row.input, row.turnStatus);
}

export async function listAgentRunInputs(input: { sessionId: string; runId: string }): Promise<AgentRunInputView[]> {
  const rows = await getDb()
    .select({ input: turnInputs, turnStatus: threadTurns.status })
    .from(turnInputs)
    .innerJoin(threadTurns, eq(threadTurns.id, turnInputs.turnId))
    .where(and(eq(turnInputs.turnId, input.runId), eq(turnInputs.threadId, input.sessionId)))
    .orderBy(turnInputs.createdAt);
  if (rows.length === 0) {
    const [run] = await getDb()
      .select({ id: threadTurns.id })
      .from(threadTurns)
      .where(and(eq(threadTurns.id, input.runId), eq(threadTurns.threadId, input.sessionId)));
    if (!run) throw new NotFoundError("agent run not found");
  }
  return rows.map((row) => view(row.input, row.turnStatus));
}

export function agentRunInputStore(token: RunLeaseToken, recoveredParts?: ReadonlySet<string>): RuntimeTurnInputStore {
  const { runId } = token;
  return {
    take: (boundary) =>
      withRunLease(token, async (tx) => {
        // Admission takes this same lease lock before inserting. No accepted row
        // can land between this drain and the SDK's decision to stop.
        if (boundary === "step-end") {
          await tx.update(turnLeases).set({ inputBoundaryClosed: true }).where(eq(turnLeases.turnId, runId));
        }
        const pending = and(eq(turnInputs.turnId, runId), eq(turnInputs.state, "accepted"));
        // A replay-safe recovery starts from its committed journal prefix. A
        // native receipt can precede that checkpoint, or survive only in it.
        const committed = boundary === "start" ? recoveredParts : undefined;
        if (committed?.size) {
          await tx
            .update(turnInputs)
            .set({ state: "delivered", reason: null, updatedAt: new Date() })
            .where(and(eq(turnInputs.turnId, runId), inArray(turnInputs.id, [...committed])));
        }
        const rows = await tx
          .select({ id: turnInputs.id, mode: turnInputs.mode, text: turnInputs.text, state: turnInputs.state })
          .from(turnInputs)
          .where(
            committed
              ? and(eq(turnInputs.turnId, runId), inArray(turnInputs.state, ["accepted", "delivered"]))
              : pending,
          )
          .orderBy(turnInputs.createdAt, turnInputs.id);
        if (rows.some((row) => row.state === "accepted")) {
          await tx.update(turnInputs).set({ state: "dispatching", reason: null, updatedAt: new Date() }).where(pending);
        }
        return rows
          .filter((row) => !committed?.has(row.id))
          .map(({ id, text, mode, state }) => ({
            id,
            text,
            mode: state === "delivered" ? "follow-up" : (mode as RuntimeInputMode),
          }));
      }),
    async open() {
      await withRunLease(token, (tx) =>
        tx.update(turnLeases).set({ inputBoundaryClosed: false }).where(eq(turnLeases.turnId, runId)),
      );
    },
    async settle(receipt) {
      await withRunLease(token, (tx) =>
        tx
          .update(turnInputs)
          .set(
            receipt.type === "delivered"
              ? { state: "delivered", stepNumber: receipt.stepNumber, reason: null, updatedAt: new Date() }
              : { reason: receipt.reason, updatedAt: new Date() },
          )
          .where(and(eq(turnInputs.turnId, runId), eq(turnInputs.id, receipt.id), eq(turnInputs.state, "dispatching"))),
      );
    },
  };
}
